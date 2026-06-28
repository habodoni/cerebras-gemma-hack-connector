# Claude Code Handoff

This repo is the Cerebras x Gemma hackathon MCP connector. It is deployed as a
Cloudflare Worker and exposes Gemma 4 31B on Cerebras as fast MCP tools for
Claude/ChatGPT.

## Current Deployment

- Worker name: `cerebras-connector`
- Live URL: `https://cerebras-connector.hussamali04.workers.dev`
- MCP SSE URL: `https://cerebras-connector.hussamali04.workers.dev/sse`
- Cloudflare account ID: `68d69f8b9cf68146fb429e8156733722`
- KV namespace binding: `OAUTH_KV`
- KV namespace ID: `d6e129bf7e514fa0bdbd5226b31a4867`
- D1 binding: `DB`
- D1 database name: `cerebras-connector-db`
- D1 database ID: `8a7402d7-c5dc-4875-8c78-d9c477069d64`

`wrangler.jsonc` has already been updated with the account, KV, and D1 IDs.

## Secrets

Secrets are intentionally not committed. Local development secrets are in
`.dev.vars`, which is gitignored.

Cloudflare Worker secrets already uploaded:

- `LOGIN_PASSWORD`
- `CEREBRAS_API_KEY`
- `EXA_API_KEY`
- `E2B_API_KEY`
- `OPENROUTER_API_KEY`

Optional secret not set yet:

- `OPENAI_API_KEY` for the `benchmark_speed` tool's OpenAI comparison.

## Verification Already Done

- `npm run typecheck` passes.
- `npx wrangler deploy --dry-run --outdir dist` passes.
- `npx wrangler deploy` succeeded.
- The root URL returns the Cerebras Connector landing/login page.

## Useful Commands

```bash
npm run typecheck
npx wrangler deploy --dry-run --outdir dist
npx wrangler deploy
```

For local development:

```bash
npx wrangler dev
```

## Product/Demo Notes

Hackathon positioning:

- Track 1: multi-agent orchestration with fast Gemma 4 31B sub-agents.
- Track 3: enterprise-ready MCP connector for fast delegated research, coding,
  vision, memory, and tool-calling workflows.

Demo-worthy tools:

- `benchmark_speed`
- `orchestrate`
- `research_swarm`
- `code_agent`
- `generate_artifact` (now supports many file types — see below)
- `create_artifact`
- `list_artifact_formats`
- `analyze_image`
- `ask_cerebras`
- `generate_chart` (Gemma + matplotlib → PNG/SVG/PDF via E2B)
- `health_check` (probes all providers, run before demos)

`generate_artifact` file-format router:

- **Native (Worker builds the file directly, sub-second):**
  - `.pptx`, `.docx`, `.xlsx` — built from raw OOXML in the Worker
  - `.md`, `.csv`, `.tsv`, `.json`, `.yaml`, `.xml`, `.html`, `.css`, `.svg`
  - All source code (`.py`, `.js`, `.ts`, `.go`, `.rs`, etc.)
- **E2B Python pipeline (~2–5s, full sandbox):**
  - Images: `.pdf` (reportlab), `.png` / `.jpg` / `.gif` / `.webp` / `.bmp` (Pillow)
  - Audio: `.wav` (stdlib), `.mp3` / `.ogg` (pydub + ffmpeg)
  - Archives: `.zip`, `.tar`, `.gz`
  - Video: `.mp4`, `.webm`, `.mov` (moviepy / ffmpeg)
  - Gemma writes Python that prints base64 to stdout; the Worker decodes and stores as
    a binary artifact in KV.

E2B is on the paid tier, so binary and video formats are fully supported — no need
to dodge them in demos.

Call `list_artifact_formats` to introspect the full list at runtime.

Important URL for MCP clients:

```text
https://cerebras-connector.hussamali04.workers.dev/sse
```

## Next Work

Recommended next steps:

1. Add the MCP connector in Claude or ChatGPT using the `/sse` URL.
2. Log in with the configured `LOGIN_PASSWORD`.
3. Test `ask_cerebras` with a small prompt.
4. Test `web_search` or `research_swarm` to verify Exa works.
5. Test `benchmark_speed`; it will compare Cerebras and OpenRouter now, and will
   include OpenAI if `OPENAI_API_KEY` is added.
6. Test `generate_artifact` for file-style outputs. It stores generated content in
   KV and returns a short `/artifact/:id` download URL instead of making ChatGPT
   type the whole file into the chat. Filenames ending in `.pptx` are handled by
   the Worker's built-in PowerPoint builder and do not need E2B.
7. Record the 60-second hackathon demo around speed, multi-agent fanout, and a
   practical workflow.
