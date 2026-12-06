// Checks whether a model on an OpenAI-compatible endpoint can be a fact-checking chat friend.
// Four checks: tool calls (the one that matters most), a 32K context, vision, and rough speed.
//
// Run: node scripts/check-endpoint.ts                      (uses CHAT_API_BASE_URL, CHAT_API_KEY, CHAT_MODEL from .env)
//      node scripts/check-endpoint.ts --base-url http://127.0.0.1:12803/v1 --model local
//      node scripts/check-endpoint.ts --list                (only list the endpoint's models)
// Options: --key <key>  --header "Name: value" (repeatable)  --skip-context  --json
// The context check sends about 30,000 tokens once; on a paid cloud endpoint that costs a few cents.
import { deflateSync, crc32 } from "node:zlib";
import { loadDotEnv, optional } from "./lib/env.ts";
import { HttpError, request, requestJson } from "./lib/http.ts";

const SCHEMA_VERSION = 1;
const CALL_TIMEOUT_MS = 180_000;
const CONTEXT_TIMEOUT_MS = 900_000;   // a slow CPU model can take minutes to read 30K tokens
const CONTEXT_TARGET_TOKENS = 30_000;
const MIN_CONTEXT_TOKENS = 32_768;
const GOOD_SPEED_TOKS = 10;
const TOOL_TRIES = 2;
const TOOL_ANSWER_MARK = "7319";
const NEEDLE = "PELICAN-4821";

interface Options { baseUrl: string; key: string; model: string; headers: Record<string, string>; skipContext: boolean; json: boolean; list: boolean }
interface Check { name: string; passed: boolean; detail: string }

function parseArgs(argv: string[]): Options {
  loadDotEnv();
  const opts: Options = {
    baseUrl: optional("CHAT_API_BASE_URL", ""),
    key: optional("CHAT_API_KEY", ""),
    model: optional("CHAT_MODEL", ""),
    headers: {},
    skipContext: false,
    json: false,
    list: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--base-url") opts.baseUrl = next();
    else if (arg === "--key") opts.key = next();
    else if (arg === "--model") opts.model = next();
    else if (arg === "--header") {
      const raw = next();
      const at = raw.indexOf(":");
      if (at < 1) throw new Error(`--header must look like "Name: value"`);
      opts.headers[raw.slice(0, at).trim()] = raw.slice(at + 1).trim();
    } else if (arg === "--skip-context") opts.skipContext = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--list") opts.list = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (opts.baseUrl === "") throw new Error("no endpoint: set CHAT_API_BASE_URL in .env or pass --base-url");
  // Inside Docker the stack reaches llama.cpp as http://llamacpp:8080; from this machine it is the published port.
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, "").replace("//llamacpp:8080", `//127.0.0.1:${optional("LLAMACPP_PORT", "12803")}`).replace("//host.docker.internal", "//127.0.0.1");
  return opts;
}

function headers(opts: Options): Record<string, string> {
  const h: Record<string, string> = { ...opts.headers };
  if (opts.key !== "" && opts.key !== "none") h.authorization = `Bearer ${opts.key}`;
  return h;
}

async function chat(opts: Options, body: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS): Promise<any> {
  return requestJson(`${opts.baseUrl}/chat/completions`, {
    method: "POST",
    headers: headers(opts),
    body: { model: opts.model, stream: false, ...body },
    timeoutMs,
    retry: true,
  });
}

function textOf(response: any): string {
  const message = response?.choices?.[0]?.message ?? {};
  return String(message.content ?? "");
}

// --- 1. Tool calls ---------------------------------------------------------------------------------

const LOOKUP_TOOL = {
  type: "function",
  function: {
    name: "lookup_fact",
    description: "Look up a fact in the encyclopedia. Always use this instead of answering from memory.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "What to look up" } },
      required: ["query"],
    },
  },
};

async function checkToolCalls(opts: Options): Promise<Check> {
  const messages: any[] = [
    { role: "system", content: "You answer facts only from the lookup_fact tool, never from memory." },
    { role: "user", content: "What is the boiling point of water at sea level? Look it up first." },
  ];
  let problem = "";
  for (let attempt = 1; attempt <= TOOL_TRIES; attempt++) {
    const first = await chat(opts, { messages, tools: [LOOKUP_TOOL], tool_choice: "auto", max_tokens: 2048 });
    const call = first?.choices?.[0]?.message?.tool_calls?.[0];
    if (!call || call?.function?.name !== "lookup_fact") {
      problem = "it answered in text instead of calling the lookup tool";
      continue;
    }
    let args: any;
    try {
      args = JSON.parse(call.function.arguments ?? "");
    } catch {
      problem = "it called the tool with broken arguments";
      continue;
    }
    if (typeof args?.query !== "string" || args.query.trim() === "") {
      problem = "it called the tool without a query";
      continue;
    }
    const second = await chat(opts, {
      messages: [
        ...messages,
        { role: "assistant", content: null, tool_calls: [call] },
        {
          role: "tool",
          tool_call_id: call.id ?? "call_0",
          content: `Encyclopedia, article "Water" (lookup id ${TOOL_ANSWER_MARK}): at sea level water boils at 100 degrees Celsius.`,
        },
      ],
      tools: [LOOKUP_TOOL],
      max_tokens: 2048,
    });
    const answer = textOf(second);
    if (!answer.includes("100")) {
      problem = "it called the tool but did not use the result in its answer";
      continue;
    }
    return { name: "tool calls", passed: true, detail: `called lookup_fact("${args.query.slice(0, 60)}") and used the result` };
  }
  return { name: "tool calls", passed: false, detail: problem };
}

// --- 2. Context ------------------------------------------------------------------------------------

const FILLER_LINE = (i: number): string => `Note ${i}: the river keeps moving while the old stone bridge stays still.`;

function needlePrompt(lines: number): any[] {
  const body = [`Remember this code: ${NEEDLE}.`];
  for (let i = 1; i <= lines; i++) body.push(FILLER_LINE(i));
  body.push("What was the code at the very start? Reply with the code only.");
  return [{ role: "user", content: body.join("\n") }];
}

async function checkContext(opts: Options): Promise<Check> {
  // Calibrate: how many tokens does one filler line cost with this model's tokenizer?
  const sample = await chat(opts, { messages: needlePrompt(200), max_tokens: 1 });
  const sampleTokens = Number(sample?.usage?.prompt_tokens ?? 0);
  const perLine = sampleTokens > 0 ? sampleTokens / 200 : 16;
  const lines = Math.floor(CONTEXT_TARGET_TOKENS / perLine);
  let response: any;
  try {
    response = await chat(opts, { messages: needlePrompt(lines), max_tokens: 1024 }, CONTEXT_TIMEOUT_MS);
  } catch (e) {
    const why = e instanceof HttpError && e.status === 400 ? "the server refused a 30K-token prompt" : "the 30K-token request failed";
    return { name: "context 32K", passed: false, detail: `${why} (${e instanceof Error ? e.message.slice(0, 160) : e})` };
  }
  const sent = Number(response?.usage?.prompt_tokens ?? 0);
  const recalled = textOf(response).includes(NEEDLE) || textOf(response).includes("4821");
  const sentText = sent > 0 ? `${sent} tokens` : "about 30K tokens";
  if (!recalled) {
    return { name: "context 32K", passed: false, detail: `sent ${sentText} and the model lost the start: the server's context is smaller than it says (Ollama: set OLLAMA_CONTEXT_LENGTH=32768)` };
  }
  if (sent > 0 && sent < CONTEXT_TARGET_TOKENS * 0.9) {
    return { name: "context 32K", passed: false, detail: `only ${sent} tokens arrived; the server cut the prompt` };
  }
  return { name: "context 32K", passed: true, detail: `read ${sentText} and found the code at the start (${MIN_CONTEXT_TOKENS} needed for long lookups)` };
}

// --- 3. Vision -------------------------------------------------------------------------------------

/** A plain one-colour PNG, built here so the check needs no image files. */
function solidPng(size: number, rgb: [number, number, number]): string {
  const row = Buffer.alloc(1 + size * 3);
  for (let x = 0; x < size; x++) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([len, typed, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit, RGB, no interlace
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

const COLOURS: Array<{ name: string; rgb: [number, number, number] }> = [
  { name: "red", rgb: [220, 20, 20] },
  { name: "blue", rgb: [20, 40, 220] },
];

async function checkVision(opts: Options): Promise<Check> {
  for (const colour of COLOURS) {
    let response: any;
    try {
      response = await chat(opts, {
        messages: [{
          role: "user",
          content: [
            { type: "text", text: "What colour is this picture? Answer with one word." },
            { type: "image_url", image_url: { url: solidPng(64, colour.rgb) } },
          ],
        }],
        max_tokens: 1024,
      });
    } catch (e) {
      return { name: "vision", passed: false, detail: "the server refused a picture" };
    }
    if (!textOf(response).toLowerCase().includes(colour.name)) {
      return { name: "vision", passed: false, detail: `it did not see the ${colour.name} picture` };
    }
  }
  return { name: "vision", passed: true, detail: "named the colour of a red and a blue picture" };
}

// --- 4. Speed --------------------------------------------------------------------------------------

async function checkSpeed(opts: Options): Promise<Check> {
  const res = await request(`${opts.baseUrl}/chat/completions`, {
    method: "POST",
    headers: headers(opts),
    body: {
      model: opts.model,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 400,
      messages: [{ role: "user", content: "In about 200 words, explain how a suspension bridge holds itself up." }],
    },
    timeoutMs: CALL_TIMEOUT_MS,
    retry: true,
  });
  if (!res.body) return { name: "speed", passed: false, detail: "no streamed answer" };
  const decoder = new TextDecoder();
  let buffer = "";
  let firstAt = 0;
  let lastAt = 0;
  let chunks = 0;
  let usageTokens = 0;
  for await (const part of res.body as any) {
    buffer += decoder.decode(part, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:") || line === "data: [DONE]") continue;
      let event: any;
      try {
        event = JSON.parse(line.slice(5));
      } catch {
        continue;
      }
      const delta = event?.choices?.[0]?.delta ?? {};
      if (delta.content || delta.reasoning_content || delta.reasoning) {
        if (firstAt === 0) firstAt = performance.now();
        lastAt = performance.now();
        chunks++;
      }
      if (event?.usage?.completion_tokens) usageTokens = Number(event.usage.completion_tokens);
    }
  }
  const seconds = (lastAt - firstAt) / 1000;
  const tokens = usageTokens > 0 ? usageTokens : chunks;
  if (tokens < 10 || seconds <= 0) return { name: "speed", passed: false, detail: "the answer was too short to time" };
  const rate = tokens / seconds;
  const feel = rate >= 30 ? "comfortable" : rate >= GOOD_SPEED_TOKS ? "usable" : "slow: answers with lookups will take minutes";
  return { name: "speed", passed: rate >= GOOD_SPEED_TOKS, detail: `about ${rate.toFixed(0)} tokens a second (${feel})` };
}

// --- main ------------------------------------------------------------------------------------------

async function listModels(opts: Options): Promise<string[]> {
  const r = await requestJson(`${opts.baseUrl}/models`, { headers: headers(opts), timeoutMs: 30_000, retry: true });
  return (Array.isArray(r?.data) ? r.data : []).map((m: any) => String(m.id));
}

async function run(opts: Options, name: string, fn: () => Promise<Check>): Promise<Check> {
  try {
    return await fn();
  } catch (e) {
    return { name, passed: false, detail: `the check could not run: ${e instanceof Error ? e.message.slice(0, 200) : e}` };
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const models = await listModels(opts);
  if (opts.list || opts.model === "") {
    console.log(`Models at ${opts.baseUrl}:\n${models.map((m) => `  ${m}`).join("\n") || "  (none listed)"}`);
    if (opts.model === "" && !opts.list) console.log("Pick one and set CHAT_MODEL in .env, or pass --model.");
    return;
  }
  if (models.length > 0 && !models.includes(opts.model)) {
    console.log(`Note: "${opts.model}" is not in the endpoint's model list (${models.slice(0, 8).join(", ")}). Trying it anyway.`);
  }

  const checks: Check[] = [];
  checks.push(await run(opts, "tool calls", () => checkToolCalls(opts)));
  checks.push(opts.skipContext ? { name: "context 32K", passed: false, detail: "skipped (--skip-context)" } : await run(opts, "context 32K", () => checkContext(opts)));
  checks.push(await run(opts, "vision", () => checkVision(opts)));
  checks.push(await run(opts, "speed", () => checkSpeed(opts)));

  const passed = checks.filter((c) => c.passed).length;
  const tools = checks[0];
  const vision = checks[2];
  const speedRate = /about (\d+) tokens a second/.exec(checks[3].detail);
  const label = (c: Check): string => (c.name === "speed" && speedRate ? `speed ${speedRate[1]} tok/s` : `${c.name} ${c.passed ? "yes" : "no"}`);
  const summary = `passes ${passed} of ${checks.length}: ${checks.map(label).join(", ")}`;
  const advice: string[] = [];
  if (!tools.passed) {
    advice.push(
      "This model will NOT fact-check: it does not call the lookup tools, so it would answer from memory.",
      "Pick a model that does tool calls, for example Qwen3 (8B or larger), Llama 3.1 or 3.3 Instruct (8B or larger),",
      "or Mistral Small 3.x. With llama.cpp, start the server with --jinja (this stack does).",
    );
  }
  advice.push(`Set VISION=${vision.passed ? "yes" : "no"} in .env, then run: node scripts/apply.ts`);

  if (opts.json) {
    console.log(JSON.stringify({ schema_version: SCHEMA_VERSION, endpoint: opts.baseUrl, model: opts.model, passed, total: checks.length, checks, vision: vision.passed, tool_calls: tools.passed, summary }, null, 2));
  } else {
    console.log(`Checking ${opts.model} at ${opts.baseUrl}`);
    for (const c of checks) console.log(`  ${c.passed ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
    console.log(`\n${opts.model} ${summary}`);
    for (const line of advice) console.log(line);
  }
  process.exitCode = tools.passed ? 0 : 1;
}

main().catch((e) => {
  console.error(`check failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
});
