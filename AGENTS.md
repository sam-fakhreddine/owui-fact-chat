# AGENTS.md

A shareable template: Open WebUI with offline Wikipedia (Kiwix), web search and a fact-first model on any OpenAI-compatible endpoint. Users set it up from README.md or by pasting SETUP_PROMPT.md into a coding agent.

## Rules for changes

- Keep it generic: no names of people, households, hosts, IP addresses or private services in any file. Examples use `127.0.0.1`, `example.com` and public projects only.
- Images are pinned `tag@sha256:digest`, at least 7 days old. Ports bind to 127.0.0.1 in the 12000 to 13000 range.
- Keys and passwords live only in `.env` and `pictures.env` (both gitignored). Scripts put keys in request headers only and never print them.
- Scripts are TypeScript run directly by Node (22.18 or newer, type stripping), with no runtime dependencies, so a user needs no install step. Dev tools come from pnpm with `pnpm-lock.yaml` and the 7-day `minimumReleaseAge` in `pnpm-workspace.yaml`.
- Every JSON settings file and script report carries `schema_version`; bump it on a shape change and keep reading the old one.
- The system prompt holds nothing that changes per turn (no date, no user name), so the model server's prompt cache keeps working. A prompt section names a tool only when the model has it (see `apply.ts`).
- Open WebUI turns every public method of a tool's `Tools` class into a tool: helpers start with `_`.

## Checks before a change lands

```sh
pnpm install --frozen-lockfile
pnpm exec tsc --noEmit
docker compose config --quiet
node scripts/check-endpoint.ts      # against a real endpoint
node scripts/apply.ts && node scripts/ask.ts
```

## Layout

- `compose.yaml`: the services. `settings/`: prompt, model, tools, filters, UI fixes. `scripts/`: apply, check, ask. `tests/screenshot.ts`: browser proof.
- `skills/`, `.claude/skills/`, `.agents/skills/`: agent skills (none yet). `briefs/`: task briefs. `outputs/`: screenshots and reports (gitignored). `.temp/`: scratch (gitignored).
