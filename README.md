# Cerebras Connector — Gemma 4 31B as an MCP sub-agent

> Built for the **Cerebras × Google DeepMind Gemma 4 24-Hour Hackathon** (June 28–29, 2026).

A remote **MCP (Model Context Protocol) connector** that plugs into Claude, ChatGPT, or any
MCP-compatible client and gives it a high-speed **Gemma 4 31B sub-agent** running on Cerebras
wafer-scale inference. The host model (Claude/GPT) becomes the orchestrator; Cerebras Gemma
becomes the fast hands that do the work — web search, multimodal vision, reasoning, batch
processing — all at thousands of tokens per second.

Deployed as a Cloudflare Worker. No server to run.

## Why this matters

A frontier LLM with an MCP tool that delegates to **Cerebras Gemma 4** transforms how agents
work:

- **10×+ faster tool calls.** The orchestrator stays responsive because each sub-task returns
  in milliseconds, not seconds.
- **Massive parallelism.** Fan out 20 grunt-tasks to Gemma 4 in one batch call. Cerebras eats
  them in the time GPT would take on one.
- **Multimodal at speed.** Pass an image; get an analysis back before the spinner finishes.
- **Agentic by default.** Gemma 4 can itself call web-search and page-fetch tools in its own
  loop, so the orchestrator gets back synthesized answers, not raw search results.

## What the connector exposes

**Multi-agent orchestration** (Track 1 — Multiverse Agents)
| Tool | What it does |
|---|---|
| `orchestrate` | Planner Gemma decomposes a goal → fans out to specialist roles (researcher, coder, critic, writer, analyzer, security/perf/style reviewer) in parallel → synthesizer combines. Reports parallel speedup. |
| `research_swarm` | Decomposer splits a question into 3–5 subqueries → N research agents with web search run in parallel → synthesizer with citations. |
| `debate` | Pro vs. con Gemma agents argue (with optional multi-round rebuttals), judge agent delivers verdict. Both sides run in parallel each round. |
| `code_crew` | Security + performance + style reviewers attack the same code in parallel; tech-lead synthesizer produces a prioritized punch list. |
| `list_specialists` | Inspect the available specialist roles + their personas. |

**Code execution (E2B sandbox)**
| Tool | What it does |
|---|---|
| `execute_code` | Run Python/bash in an isolated E2B sandbox. Returns stdout/stderr/exit_code. |
| `code_agent` | Autonomous coder: Gemma writes code → runs it → sees real output → debugs → reports. Write-run-debug loop at Cerebras speed. |
| `code_executor` specialist | Available to `orchestrate` — Gemma agent that uses execute_code aggressively to verify any claim. |

**Artifacts — downloadable files (Gemma 4 makes real files)**
| Tool | What it does |
|---|---|
| `create_artifact` | Stash provided content into KV; return a short `/artifact/:id` download URL. |
| `generate_artifact` | Gemma 4 builds a file from your prompt and returns a download link. **Smart router by extension** (see below). |
| `list_artifact_formats` | Inspect every supported format grouped by build path. |
| `generate_chart` | One-shot chart generator: Gemma + matplotlib → real PNG/SVG/PDF. Pass a description + optional chart kind. |

**Ops + diagnostics**
| Tool | What it does |
|---|---|
| `health_check` | Probe every provider (Cerebras, Exa, E2B, OpenAI, OpenRouter) in parallel. Returns per-provider status + latency + overall verdict. Run before demos. |

**Supported file formats:**
- **Native fast path — Worker builds the file directly:**
  - **Office docs:** `.pptx`, `.docx`, `.xlsx` — built directly from raw OOXML (zip + XML in the Worker)
  - **Text-like:** `.md`, `.csv`, `.tsv`, `.json`, `.yaml`, `.xml`, `.html`, `.css`, `.svg`, `.txt`, `.rtf`, `.tex`
  - **Source code:** `.py`, `.js`, `.ts`, `.tsx`, `.jsx`, `.go`, `.rs`, `.java`, `.c`, `.cpp`, `.h`, `.sh`, `.sql`, `.toml`, `.ini` and more
- **E2B Python path — Gemma writes Python → sandbox executes → real binary file:**
  - **Images:** `.pdf` (reportlab), `.png` / `.jpg` / `.gif` / `.webp` / `.bmp` / `.ico` (Pillow)
  - **Audio:** `.wav` (stdlib), `.mp3` / `.ogg` (pydub + ffmpeg)
  - **Archives:** `.zip`, `.tar`, `.gz`
  - **Video:** `.mp4`, `.webm`, `.mov` (moviepy / ffmpeg) — animated GIFs and short clips
  - Animated GIFs make the most visually impressive demo output

**Single-agent + streaming**
| Tool | What it does |
|---|---|
| `ask_cerebras` | Delegate a task to Gemma 4 31B with optional web-search tool calling. Returns response + `tokens_per_second` + `total_time_ms`. |
| `ask_cerebras_batch` | Run up to 20 independent tasks in parallel on Cerebras. |
| `stream_fast` | Streaming variant that reports Time-To-First-Token (TTFT). |
| `web_search` | Gemma 4 autonomously searches the web (via Exa) and synthesizes an answer. |
| `analyze_image` | Multimodal: pass a base64 image, get a Gemma 4 analysis at Cerebras speed. |

**Demo + memory**
| Tool | What it does |
|---|---|
| `benchmark_speed` | **Demo gold:** runs the same prompt on Cerebras + OpenAI GPT-4o-mini + OpenRouter (GPU Gemma) in parallel and reports the speedup factor for both baselines. |
| Memory tools | `list_categories`, `read_records`, `add_record`, `update_record`, `search_memory`, `create_category` — D1-backed persistent memory. |
| `sanitized_query` | Privacy gateway: answers from private memory without leaking raw rows. |

Every Cerebras response includes timing metadata (`tokens_per_second`, `total_time_ms`,
`total_tokens`) so clients can surface the speed advantage in their UI.

## Architecture

```
┌─────────────────┐    MCP/OAuth    ┌──────────────────────┐    Cerebras API   ┌────────────────┐
│ Claude / GPT    │ ──────────────▶ │ Cloudflare Worker    │ ───────────────▶  │ Gemma 4 31B    │
│ (orchestrator)  │                 │ (this repo)          │   3000+ tok/s     │ on Cerebras    │
└─────────────────┘                 │                      │                   └────────────────┘
                                    │  ┌────────────────┐  │
                                    │  │ Tool executor  │  │    Exa API
                                    │  │ (web search,   │  │ ─────────▶ Web search results
                                    │  │  page fetch)   │  │
                                    │  └────────────────┘  │
                                    │  ┌────────────────┐  │
                                    │  │ D1 memory + caps│ │
                                    │  └────────────────┘  │
                                    └──────────────────────┘
```

The orchestrator (Claude/ChatGPT) calls `ask_cerebras`. Inside, Gemma 4 may invoke its own
tools (web search, page fetch) in an agentic loop — so the orchestrator gets back a
synthesized final answer, not partial intermediate state.

## Deploy

```bash
npm install
npx wrangler login

# Create resources — paste the returned IDs into wrangler.jsonc
npx wrangler kv namespace create OAUTH_KV
npx wrangler d1 create cerebras-connector-db

# Set secrets
npx wrangler secret put CEREBRAS_API_KEY   # required
npx wrangler secret put LOGIN_PASSWORD     # required
npx wrangler secret put EXA_API_KEY        # optional — enables web_search
npx wrangler secret put E2B_API_KEY        # optional — enables execute_code, code_agent, binary artifacts
npx wrangler secret put OPENAI_API_KEY     # optional — enables benchmark vs GPT-4o-mini
npx wrangler secret put OPENROUTER_API_KEY # optional — enables benchmark vs GPU Gemma

npx wrangler deploy
```

Then add the connector in your MCP client:
- **Claude:** Settings → Connectors → Add custom connector → `https://<your-worker>.workers.dev/sse`
- **ChatGPT:** Settings → Connectors → Add MCP server → same URL.

Sign in with your `LOGIN_PASSWORD` on first use.

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in CEREBRAS_API_KEY, LOGIN_PASSWORD, EXA_API_KEY
npx wrangler dev                  # http://localhost:8787
```

## Configuration (wrangler.jsonc `vars`)

| Var | Default | Meaning |
|---|---|---|
| `CEREBRAS_BASE_URL` | `https://api.cerebras.ai/v1` | Cerebras API endpoint |
| `CEREBRAS_MODEL` | `gemma-4-31b` | Model ID |
| `CEREBRAS_REASONING_EFFORT` | `none` | `none` / `low` / `medium` / `high` — default reasoning level |
| `SUB_AGENT_TIMEOUT_MS` | `60000` | Per-request timeout |
| `SUB_AGENT_BATCH_CONCURRENCY` | `5` | Parallel sub-agent calls in batch mode |
| `CAP_*` / `MAX_*` | see file | Per-tenant fail-closed caps (calls + tokens, daily + monthly) |
| `EXPOSE_RAW_MEMORY` | `true` | `false` hides raw memory tools — only privacy-gateway access |

## Demo script (for the 60-sec video)

1. **Speed reveal:** "Run `benchmark_speed` on prompt: 'Write a Python function for prime
   detection.'" → side-by-side: Cerebras `~250ms / 3200 tok/s`, OpenAI `~3500ms / 90 tok/s`.
   **14× faster** on screen.
2. **Multi-agent reveal:** "Use `orchestrate` to design a launch plan for a small SaaS
   product." → 4 specialists (planner, researcher, critic, writer) execute in parallel on
   Cerebras and finish before a single GPU call would. The result includes plan, every
   agent's output, and `parallel_speedup: "4.2x faster than sequential"`.
3. **Research swarm:** "Use `research_swarm` to investigate: 'What are the leading
   approaches to reducing LLM hallucinations in 2026?'" → decomposer breaks into 4 angles,
   research agents hit the web in parallel, synthesizer returns cited answer in seconds.
4. **Code agent reveal:** "Use `code_agent` to find the sum of squares of all primes
   under 1000." → Gemma 4 writes Python, runs it in E2B, sees the actual number, reports.
   Whole loop in 1–2 seconds.
5. **Artifact reveal:** "Use `generate_artifact` to produce `cerebras-vs-gpu.pptx`, a
   5-slide deck comparing Cerebras and GPU inference." → Worker builds a real PowerPoint
   file natively (no E2B) and returns a short download URL in <1 second.
6. **Chart reveal:** "Use `generate_chart` to produce a bar chart of tokens/sec for
   Cerebras (3200), OpenRouter (180), and OpenAI (90)." → Gemma writes matplotlib code,
   E2B renders it, you get a real PNG download in 2–3 seconds.
7. **Multimodal flourish:** "Use `analyze_image` on [paste base64]." → Gemma 4 describes
   in milliseconds.

> **Pre-demo:** run `health_check` once. If anything is red, you'll know before you hit record.

## Hackathon tracks

- **Track 1 — Multiverse Agents:** Multi-agent orchestration (Claude + Gemma) with
  multimodal (images) + agentic tool calling. Innovation: the connector IS the multi-agent
  pattern — any MCP client gets a Cerebras sub-agent for free.
- **Track 3 — Enterprise Impact:** Drop-in productivity boost for any team already using
  Claude/ChatGPT. Adds web search, vision, and 10× faster bulk operations with per-tenant
  caps for billing safety.

## License

MIT.
