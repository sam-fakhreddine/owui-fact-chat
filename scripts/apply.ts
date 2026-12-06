// Puts the settings in settings/ into a running Open WebUI: the filters, the lookup tools and the
// "Fact Friend" model with its fact-first prompt. Safe to run again: it creates what is missing and
// updates what changed. Run: node scripts/apply.ts   (reads .env next to compose.yaml)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, loadDotEnv, optional, required, yes } from "./lib/env.ts";
import { OpenWebUI, PUBLIC_READ } from "./lib/owui.ts";

const SETTINGS = join(ROOT, "settings");
const SUPPORTED_SCHEMA = 1;
const MARKER = "managed by fact-chat apply";

interface FunctionEntry { id: string; name: string; file: string; active: boolean; global: boolean; valves: Record<string, unknown> }
interface ToolEntry { id: string; name: string; file: string; needs_vision: boolean; valves: Record<string, unknown> }

function readJson(file: string): any {
  const data = JSON.parse(readFileSync(join(SETTINGS, file), "utf8"));
  if (data?.schema_version !== SUPPORTED_SCHEMA) {
    throw new Error(`${file}: schema_version ${data?.schema_version} is not supported (this script reads ${SUPPORTED_SCHEMA})`);
  }
  return data;
}

function readSource(file: string): string {
  if (file.startsWith("/") || file.split("/").includes("..")) throw new Error(`${file}: must be a path inside settings/`);
  return readFileSync(join(SETTINGS, file), "utf8");
}

async function applyFunctions(ui: OpenWebUI, entries: FunctionEntry[]): Promise<string[]> {
  const report: string[] = [];
  const live: any[] = await ui.get("/api/v1/functions/");
  const liveIds = new Set(live.map((f) => f.id));
  for (const fn of entries) {
    const form = { id: fn.id, name: fn.name, content: readSource(fn.file), meta: { description: MARKER } };
    if (liveIds.has(fn.id)) {
      await ui.post(`/api/v1/functions/id/${fn.id}/update`, form);
    } else {
      await ui.post("/api/v1/functions/create", form);
    }
    if (Object.keys(fn.valves).length > 0) await ui.post(`/api/v1/functions/id/${fn.id}/valves/update`, fn.valves);
    const now = await ui.get(`/api/v1/functions/id/${fn.id}`);
    if (Boolean(now.is_active) !== fn.active) await ui.post(`/api/v1/functions/id/${fn.id}/toggle`);
    if (Boolean(now.is_global) !== fn.global) await ui.post(`/api/v1/functions/id/${fn.id}/toggle/global`);
    report.push(`filter ${fn.name}: ${fn.active ? "on" : "installed, off"}`);
  }
  return report;
}

async function applyTools(ui: OpenWebUI, entries: ToolEntry[], vision: boolean, kiwixPublicUrl: string): Promise<{ ids: string[]; report: string[] }> {
  const report: string[] = [];
  const ids: string[] = [];
  const live: any[] = await ui.get("/api/v1/tools/");
  const liveIds = new Set(live.map((t) => t.id));
  for (const tool of entries) {
    const form = { id: tool.id, name: tool.name, content: readSource(tool.file), meta: { description: MARKER } };
    if (liveIds.has(tool.id)) {
      await ui.post(`/api/v1/tools/id/${tool.id}/update`, form);
    } else {
      await ui.post("/api/v1/tools/create", form);
    }
    const valves = tool.id === "wiki_lookup" ? { ...tool.valves, public_url: kiwixPublicUrl } : tool.valves;
    if (Object.keys(valves).length > 0) await ui.post(`/api/v1/tools/id/${tool.id}/valves/update`, valves);
    await ui.post(`/api/v1/tools/id/${tool.id}/access/update`, { access_grants: PUBLIC_READ });
    const used = !tool.needs_vision || vision;
    if (used) ids.push(tool.id);
    report.push(`tool ${tool.name}: ${used ? "on" : "installed, off (VISION=no)"}`);
  }
  return { ids, report };
}

async function applyModel(ui: OpenWebUI, model: any, baseModel: string, toolIds: string[], vision: boolean, pictures: boolean): Promise<string> {
  const form = {
    id: model.id,
    base_model_id: baseModel,
    name: model.name,
    meta: {
      description: model.description,
      capabilities: { ...model.capabilities, vision, image_generation: pictures },
      builtinTools: { ...model.builtin_tools, image_generation: pictures },
      toolIds,
      defaultFeatureIds: pictures ? [...model.default_features, "image_generation"] : model.default_features,
      suggestion_prompts: model.suggestions,
      tags: [{ name: MARKER }],
    },
    // Only the sections for tools the model really has: a prompt that names a missing tool confuses it.
    params: {
      ...model.params,
      system: [
        readSource(model.system_file),
        vision ? readSource(model.vision_system_file) : "",
        pictures ? readSource(model.pictures_system_file) : "",
      ].join(""),
    },
    is_active: true,
  };
  const live: any[] = await ui.get("/api/v1/models/all");
  const exists = live.some((m) => m.id === model.id);
  if (exists) {
    await ui.post("/api/v1/models/model/update", form);
  } else {
    await ui.post("/api/v1/models/create", form);
  }
  // From Open WebUI 0.13, sharing is saved only through this call; model/update ignores access_grants.
  await ui.post("/api/v1/models/model/access/update", { id: model.id, access_grants: PUBLIC_READ });
  return `model ${model.name} on ${baseModel}: ${exists ? "updated" : "created"}, vision ${vision ? "on" : "off"}, pictures ${pictures ? "on" : "off"}, tools ${toolIds.join(", ")}`;
}

async function main(): Promise<void> {
  loadDotEnv();
  const owuiUrl = optional("OWUI_URL", `http://127.0.0.1:${optional("OWUI_PORT", "12800")}`);
  const kiwixPublicUrl = `http://127.0.0.1:${optional("KIWIX_PORT", "12801")}`;
  const chatModel = required("CHAT_MODEL");
  const vision = yes(optional("VISION", "no"));
  const pictures = yes(optional("ENABLE_PICTURES", "false"));

  const ui = new OpenWebUI(owuiUrl);
  await ui.waitHealthy(240);
  await ui.signIn(required("ADMIN_EMAIL"), required("ADMIN_PASSWORD"));
  console.log(`Open WebUI ${await ui.version()} at ${owuiUrl}`);

  const seen = await ui.connectionModelIds();
  if (!seen.includes(chatModel)) {
    const list = seen.length > 0 ? seen.join(", ") : "none (is the model server up, and is CHAT_API_BASE_URL right?)";
    throw new Error(`CHAT_MODEL "${chatModel}" is not offered by your model server. Models it offers: ${list}`);
  }

  const report: string[] = [];
  report.push(...(await applyFunctions(ui, readJson("functions.json").functions)));
  const tools = await applyTools(ui, readJson("tools.json").tools, vision, kiwixPublicUrl);
  report.push(...tools.report);
  report.push(await applyModel(ui, readJson("model.json"), chatModel, tools.ids, vision, pictures));
  for (const line of report) console.log(`  ${line}`);
  console.log(`Done. Open ${owuiUrl} and pick "Fact Friend".`);
}

main().catch((e) => {
  console.error(`apply failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
