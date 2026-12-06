# Fact Chat: a chat friend that looks things up

A ready-made [Open WebUI](https://github.com/open-webui/open-webui) setup whose model checks facts before it answers. It looks in an offline copy of Wikipedia first, then the web, and puts the source next to each fact. When you say something wrong and ask "right?", it checks first and tells you plainly.

It runs on your own computer with Docker. You bring the model: run one locally, or point it at any OpenAI-compatible service.

The easy way: open `SETUP_PROMPT.md`, paste it into Claude Code (or a similar coding agent) in this folder, and answer its questions. The rest of this page is the manual way.

## What you get

| Piece | What it does |
|---|---|
| Open WebUI 0.13.5 | The chat app, at http://127.0.0.1:12800 |
| Kiwix | Serves the offline Wikipedia file you pick |
| SearXNG (optional) | Private web search, no key needed. Or use a Brave Search key instead |
| llama.cpp (optional) | Runs a model on this computer. Skip it if you bring your own endpoint |
| "Fact Friend" model | Your model plus the fact-first prompt and the lookup tools |
| Filters | Markdown tidy (fixes broken formatting), Speed line (time and tokens per second under each answer), Deslopify (optional, off: plainer wording) |
| UI fixes | The (i) button under an answer opens a readable pop-up; plain-text code blocks wrap |

Every port listens on 127.0.0.1 only, so other machines cannot reach it. No telemetry, no update checks.

## Privacy

With the local model (llama.cpp, Ollama, LM Studio on your machine) and SearXNG, chats stay on your computer; only the web search queries go out, through your SearXNG to the search engines. With a cloud endpoint (OpenRouter, OpenAI and the like), your chats and everything the model looks up go to that provider. With a Brave key, your search queries go to Brave. Only the fully local option keeps everything at home.

## What you need

- Docker with Compose v2 (`docker compose version`).
- Node.js 22.18 or newer for the setup scripts, or none: every script also runs in a Node container (see "Without Node" below).
- Disk for Wikipedia (table below) and, for a local model, the model file.
- For a local model: a GPU helps a lot. On CPU only, expect slow answers.

## Step by step

1. Copy the settings file and fill it in:

   ```sh
   cp .env.example .env
   openssl rand -hex 32   # paste as WEBUI_SECRET_KEY
   openssl rand -hex 32   # paste as SEARXNG_SECRET
   ```

   Set `ADMIN_EMAIL` and a long `ADMIN_PASSWORD`. That account is made at first start.

2. Pick and download Wikipedia into `./zim` (sizes from download.kiwix.org, December 2026):

   | File | Size | What is in it |
   |---|---|---|
   | `wikipedia_en_top_mini_2026-09.zim` | 283 MB | the top 50,000 articles, intro and facts box only |
   | `wikipedia_en_top_nopic_2026-09.zim` | 2.6 GB | the top 50,000 articles, full text |
   | `wikipedia_en_all_mini_2026-09.zim` | 13 GB | every article, intro and facts box only |
   | `wikipedia_en_all_nopic_2026-06.zim` | 49 GB | every article, full text, no pictures (the best fit for fact checks) |
   | `wikipedia_en_all_maxi_2026-08.zim` | 119 GB | every article with pictures |

   ```sh
   mkdir -p zim
   curl -L -o zim/wikipedia_en_all_nopic_2026-06.zim https://download.kiwix.org/zim/wikipedia/wikipedia_en_all_nopic_2026-06.zim
   ```

   Newer files appear over time at https://download.kiwix.org/zim/wikipedia/ (other languages too). Set `ZIM_FILE` in `.env` to the file name.

3. Pick your model, one of:

   - **Your own endpoint.** Set `CHAT_API_BASE_URL`, `CHAT_API_KEY` and `CHAT_MODEL` (examples in `.env.example`), and leave `llamacpp` out of `COMPOSE_PROFILES`. For Ollama or LM Studio on the same machine, use `http://host.docker.internal:<port>/v1` and make the server listen on all addresses, not only 127.0.0.1 (Ollama: `OLLAMA_HOST=0.0.0.0`). Ollama also needs `OLLAMA_CONTEXT_LENGTH=32768`, or it cuts long lookups short.
   - **The local llama.cpp server.** Put a `.gguf` model file in `./models`, set `LLAMACPP_MODEL_FILE`, keep `llamacpp` in `COMPOSE_PROFILES`, and set `CHAT_API_BASE_URL=http://llamacpp:8080/v1` and `CHAT_MODEL` equal to `LLAMACPP_ALIAS`. For an NVIDIA GPU, set `LLAMACPP_IMAGE` to the CUDA image from `.env.example` and start with `-f compose.yaml -f compose.nvidia.yaml`.

   A rough guide for a local model (Q4_K_M files from Hugging Face, sizes approximate):

   | Your hardware | Try |
   |---|---|
   | CPU only, 16 GB RAM | Qwen3 8B (about 5 GB). Slow: expect a minute or more per answer |
   | GPU with 8 GB | Qwen3 8B |
   | GPU with 12 to 16 GB | Qwen3 14B (about 9 GB) |
   | GPU with 24 GB or more | Qwen3 30B-A3B (about 18 GB) or Mistral Small 3.2 24B |

   Whatever you pick, the check in step 5 decides.

4. Start it:

   ```sh
   docker compose up -d
   docker compose ps          # wait until every service says healthy
   ```

5. Check your model. The most important line is tool calls: a model that cannot call tools cannot look anything up, so it would answer from memory.

   ```sh
   node scripts/check-endpoint.ts
   ```

   It prints something like `passes 3 of 4: tool calls yes, context 32K yes, vision no, speed 24 tok/s`. Set `VISION=yes` in `.env` only if the vision check passed. The context check sends about 30,000 tokens once; on a paid service that costs a few cents (`--skip-context` skips it).

6. Put the settings in:

   ```sh
   node scripts/apply.ts
   ```

   Safe to run again whenever you change something in `settings/` or `.env`.

7. Open http://127.0.0.1:12800, sign in, and ask a fact, for example "Is it true the Eiffel Tower was finished in 1899?". The answer should say no, give 1889, and name "Offline Wikipedia" as the source. Or from the terminal: `node scripts/ask.ts`.

## Without Node

Run any script in a Node container instead (from this folder):

```sh
docker run --rm --network host -u "$(id -u):$(id -g)" -v "$PWD":/w:ro -w /w docker.io/library/node:24.22.1-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53 node scripts/apply.ts
```

`--network host` lets the script reach 127.0.0.1:12800. On Docker Desktop (Mac, Windows), use `-e OWUI_URL=http://host.docker.internal:12800` instead.

## Pictures (optional, off)

Making pictures needs a ComfyUI server you run yourself, reachable from the Open WebUI container. Set `ENABLE_PICTURES=true` and `COMFYUI_BASE_URL` in `.env`. Open WebUI ships a default ComfyUI workflow; to use your own, export it from ComfyUI in API format and put it in a file named `pictures.env` next to `compose.yaml`, as `COMFYUI_WORKFLOW='<the JSON on one line>'`, with `COMFYUI_WORKFLOW_NODES` and `IMAGE_GENERATION_MODEL` (the Open WebUI docs for ComfyUI explain the node mapping). Admin panel changes would be lost at restart, so keep them in that file. Then `docker compose up -d` and run `node scripts/apply.ts` again so the model gets the picture tools and prompt. This part was not tested end to end in this template.

## Changing things

- The prompt: `settings/prompts/fact-friend.md` (plus `pictures.md` when `VISION=yes`, `making-pictures.md` when pictures are on). Run `node scripts/apply.ts` after editing.
- Filters on or off: `"active"` in `settings/functions.json`.
- Open WebUI settings: `compose.yaml`. Changes in the Admin panel are lost at restart on purpose, so this folder stays the one place your settings live.
- The prompt has no date or other changing text in it, so the model server can reuse its prompt cache from one turn to the next. Keep it that way: a filter that stamps the time on each message makes every turn re-read the whole chat.

## Troubleshooting

| Problem | Fix |
|---|---|
| `apply` says CHAT_MODEL is not offered | The name must match exactly; `node scripts/check-endpoint.ts --list` shows the names |
| Answers never cite anything | Run the check: tool calls must pass. Also make sure the chat uses "Fact Friend" |
| Kiwix is unhealthy | `ZIM_FILE` must match a file in `./zim` exactly |
| Web search finds nothing | `docker compose ps`: is `searxng` running? Is `searxng` in `COMPOSE_PROFILES`? |
| Answers cut off in long lookups | The model's context is too small (Ollama: `OLLAMA_CONTEXT_LENGTH=32768`; llama.cpp: `LLAMACPP_CONTEXT`) |

## Files

| Path | What |
|---|---|
| `compose.yaml`, `compose.nvidia.yaml` | The services |
| `.env.example` | Every setting, with notes |
| `settings/` | Prompt, model, tools, filters and UI fixes that `apply` puts in |
| `scripts/apply.ts` | Puts the settings into Open WebUI |
| `scripts/check-endpoint.ts` | Tests a model: tool calls, 32K context, vision, speed |
| `scripts/ask.ts` | Asks one question through the API and checks for a source |
| `tests/screenshot.ts` | Same, in a real browser, with phone and desktop screenshots |
| `SETUP_PROMPT.md` | The guided setup for a coding agent |
| `THIRD_PARTY.md` | Code from other projects and its licences |
| `LICENSE` | MIT |

## Licence

MIT, see `LICENSE`. Two files come from other projects under their own licences (MIT and Apache-2.0); `THIRD_PARTY.md` lists them.
