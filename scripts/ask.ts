// Asks Fact Friend one question through the Open WebUI API and checks that the answer cites a source.
// Run: node scripts/ask.ts "Who designed the Eiffel Tower?"
// Exit code 0 when the answer names an offline Wikipedia or web source, 1 when it does not.
//
// Why it starts a saved chat: Open WebUI runs the tool loop (model calls a tool, gets the result, answers)
// only for a chat it manages. A bare API call gets the model's first reply, which is just the tool call.
// Sending parent_id: null plus a message id makes Open WebUI create the chat and run the full loop in the
// background; this script then reads the finished answer back from the chat.
import { randomUUID } from "node:crypto";
import { loadDotEnv, optional, required } from "./lib/env.ts";
import { OpenWebUI } from "./lib/owui.ts";

const ANSWER_TIMEOUT_MS = 900_000;   // lookups on a slow local model can take minutes
const POLL_MS = 3000;
const DEFAULT_QUESTION = "Who designed the Eiffel Tower, and in what year was it finished?";
const SOURCE_MARKS = [/offline wikipedia/i, /wikipedia/i, /https?:\/\//i];

async function findMessage(ui: OpenWebUI, messageId: string): Promise<any | undefined> {
  const chats: any[] = await ui.get("/api/v1/chats/");
  for (const summary of chats.slice(0, 5)) {
    const chat = await ui.get(`/api/v1/chats/${summary.id}`);
    const message = chat?.chat?.history?.messages?.[messageId];
    if (message) return message;
  }
  return undefined;
}

async function main(): Promise<void> {
  loadDotEnv();
  const question = process.argv[2] ?? DEFAULT_QUESTION;
  const ui = new OpenWebUI(optional("OWUI_URL", `http://127.0.0.1:${optional("OWUI_PORT", "12800")}`));
  await ui.waitHealthy(60);
  await ui.signIn(required("ADMIN_EMAIL"), required("ADMIN_PASSWORD"));

  const messageId = randomUUID();
  const started = performance.now();
  // API calls get only the tools they name (web search is added for the browser UI only).
  await ui.postRaw("/api/chat/completions", {
    model: "fact-friend",
    stream: true,
    parent_id: null,
    id: messageId,
    tool_ids: ["wiki_lookup"],
    messages: [{ role: "user", content: question }],
  }, 60_000);

  let message: any;
  while (performance.now() - started < ANSWER_TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    message = await findMessage(ui, messageId);
    if (message?.done === true) break;
  }
  if (message?.done !== true) throw new Error(`no finished answer within ${ANSWER_TIMEOUT_MS / 1000} s`);

  const seconds = ((performance.now() - started) / 1000).toFixed(0);
  const answer = String(message.content ?? "");
  const calls = (message.output ?? []).filter((o: any) => o.type === "function_call").map((o: any) => `${o.name}(${o.arguments})`);
  console.log(`Q: ${question}\n\nA (about ${seconds} s):\n${answer}\n`);
  for (const call of calls) console.log(`tool call: ${call}`);
  for (const s of message.sources ?? []) console.log(`source: ${s?.source?.name ?? "?"} ${s?.source?.url ?? ""}`);
  const cited = SOURCE_MARKS.some((re) => re.test(answer));
  console.log(cited ? "PASS: the answer cites a source." : "FAIL: no source in the answer.");
  process.exitCode = cited ? 0 : 1;
}

main().catch((e) => {
  console.error(`ask failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
});
