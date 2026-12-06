# Setup prompt

Open a terminal in this folder, start Claude Code (or another coding agent that can run commands), and paste everything below the line.

---

Set up the "Fact Chat" stack in this folder for me: Open WebUI with offline Wikipedia, web search and a fact-first model. Read README.md first; it is the reference for every step. Work step by step, show me each command before you run it, and stop to ask when something fails instead of guessing.

Rules:
- Never print, echo or paste my keys or passwords. Write them only into `.env` (and `pictures.env` if used). Generate secrets with `openssl rand -hex 32`.
- Keep every port on 127.0.0.1. Do not change `compose.yaml` unless a step below says so.
- Do not install anything system-wide without asking.

1. Ask me, in one message:
   - My operating system, GPU (make and memory, or none), RAM, and free disk space in this folder.
   - Do I already have a model server (Ollama, LM Studio, vLLM, llama.cpp) or a cloud endpoint (OpenRouter, OpenAI or another OpenAI-compatible one)? If yes: its base URL, the model name, and whether it needs a key (I will type the key into `.env` myself, or you ask me for it in a way that does not show it on screen).
   - Web search: private SearXNG (no key, the default) or a Brave Search API key?
   - Do I want pictures (needs my own ComfyUI)? Default no.

2. Check the tools: `docker compose version` must work. `node --version` should be 22.18 or newer; if Node is missing, use the "Without Node" container command from README.md for every script.

3. Pick Wikipedia by my free disk, using the table in README.md: under 10 GB free, `wikipedia_en_top_nopic` (2.6 GB) or `top_mini` (283 MB); 60 GB or more free, `wikipedia_en_all_nopic` (49 GB, the best for facts). Leave at least 10 GB spare. Check https://download.kiwix.org/zim/wikipedia/ for the newest file of that kind, tell me its size, and download it into `./zim` in the background (it can take hours for the big one; carry on with the next steps meanwhile).

4. The model:
   - My own endpoint: use it. Run `node scripts/check-endpoint.ts --base-url <url> --list` (with `--key` only if it needs one) to see the exact model names.
   - No endpoint: pick a model size from the table in README.md for my hardware, tell me which and why, find the official GGUF (Q4_K_M) on Hugging Face, and download it into `./models`. For an NVIDIA GPU, use the CUDA image and `compose.nvidia.yaml` as README.md says.

5. Write `.env` from `.env.example` with everything decided above: admin email and generated password (tell me where the password is, never show it), secrets, endpoint, model, `ZIM_FILE`, web search, `COMPOSE_PROFILES`.

6. Start it: `docker compose up -d` (add `-f compose.yaml -f compose.nvidia.yaml` for NVIDIA). Wait until `docker compose ps` shows every service healthy; if one is not, read its logs and fix it.

7. Run the capability check: `node scripts/check-endpoint.ts`. Show me its summary line ("passes N of 4: ..."). If tool calls fail, tell me plainly that this model will not fact-check, suggest a model that will, and stop until I decide. Set `VISION=yes` in `.env` only if the vision check passed.

8. Apply the settings: `node scripts/apply.ts`. It must end with "Done".

9. Prove it: run `node scripts/ask.ts "Is it true that the Eiffel Tower was finished in 1899?"`. It must print PASS and the answer must name "Offline Wikipedia" (or a web page) as its source. If the Wikipedia download is still running, say so, and repeat this step once it is done and Kiwix is healthy (`ask.ts` uses the offline Wikipedia only; web search works in the browser chat).

10. Finish by telling me: the address (http://127.0.0.1:12800), where the admin password is, what passed in the check, and to ask a fact in the chat myself and confirm the answer cites a source.
