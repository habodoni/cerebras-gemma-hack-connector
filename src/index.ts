/**
 * Cerebras Gemma 4 MCP Connector — remote MCP server on Cloudflare Workers.
 *
 * Claude/ChatGPT connects over OAuth, then calls these tools:
 *   - multi-agent:  orchestrate, research_swarm, debate, code_crew, list_specialists
 *   - code exec:    execute_code, code_agent          (E2B sandbox)
 *   - artifacts:    create_artifact, generate_artifact (downloadable files incl. PPTX)
 *   - delegate:     ask_cerebras, ask_cerebras_batch, stream_fast
 *   - search:       web_search                         (Gemma 4 searches via Exa)
 *   - vision:       analyze_image                      (Gemma 4 multimodal)
 *   - demo:         benchmark_speed                    (3-way: Cerebras vs OpenAI vs OpenRouter)
 *   - memory:       list_categories, read_records, add_record, update_record,
 *                   search_memory, create_category     (D1 "spreadsheet brain")
 *   - privacy:      sanitized_query
 *
 * Powered by Cerebras ultra-fast inference — Gemma 4 31B at thousands of tokens/sec.
 */

import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { Env, Props } from "./types";
import type { MemoryStore } from "./memory";
import { D1Memory, CategoryNotFoundError } from "./memory";
import { OutboundGuard } from "./guard";
import { askCerebras, askMany, cerebrasModel, SubAgentUnavailableError } from "./subagent";
import type { ChatResult } from "./subagent";
import { assertWithinCaps, recordUsage, estimateTokens, caps, CapExceededError } from "./usage";
import { sanitizedQuery } from "./sanitizer";
import { AuthHandler } from "./auth";
import { allTools, createToolExecutor } from "./web-search";
import { benchmark } from "./benchmark";
import { orchestrate, researchSwarm, debate, codeCrew, streamWithTTFT, SPECIALISTS } from "./orchestrator";
import { executeCode, codeAgent } from "./code-exec";
import { generateArtifact, saveArtifact, listArtifactFormats, generateChart } from "./artifacts";
import { healthCheck } from "./health-check";

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

const ok = (data: unknown): ToolResult => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});
const err = (message: string): ToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

function describeError(e: unknown, category: string, cats: string[]): string {
  if (e instanceof CategoryNotFoundError) {
    return `Unknown category '${category}'. Available categories: ${cats.join(", ")}.`;
  }
  return e instanceof Error ? e.message : String(e);
}

function formatCerebrasResult(result: ChatResult): Record<string, unknown> {
  const out: Record<string, unknown> = {
    model: "gemma-4-31b",
    response: result.content,
  };
  if (result.timeInfo?.tokens_per_second) {
    out.tokens_per_second = Math.round(result.timeInfo.tokens_per_second);
  }
  if (result.timeInfo?.total_time) {
    out.total_time_ms = Math.round(result.timeInfo.total_time * 1000);
  }
  if (result.usage) {
    out.usage = result.usage;
  }
  return out;
}

export class SafeAgentMCP extends McpAgent<Env, Record<string, never>, Props> {
  server = new McpServer({ name: "cerebras-connector", version: "1.0.0" });

  private tenantId(): string {
    return this.props?.sub || this.props?.user || "owner";
  }

  private async buildMemory(): Promise<MemoryStore> {
    const d1 = new D1Memory(this.env.DB);
    await d1.init();
    return d1;
  }

  async init(): Promise<void> {
    const mem = await this.buildMemory();
    const guard = new OutboundGuard();
    const exposeRaw = (this.env.EXPOSE_RAW_MEMORY ?? "true") !== "false";
    const toolExecutor = createToolExecutor(this.env);
    const tools = allTools();

    // ---- Cerebras delegation (core value prop) --------------------------------

    this.server.tool(
      "ask_cerebras",
      "Delegate a task to Gemma 4 31B running on Cerebras ultra-fast inference. " +
        "Gemma can use tools (web search, page fetching) autonomously to answer questions " +
        "that need current information. Returns the response plus Cerebras speed metrics " +
        "(tokens/sec, latency). Use for: research, summarization, analysis, code generation, " +
        "translation, extraction, classification, or any task benefiting from fast inference.",
      {
        prompt: z.string().describe("The task or question for Gemma 4"),
        system: z.string().optional().describe("Optional system prompt to guide behavior"),
        enable_tools: z.boolean().optional().describe("Let Gemma use web search and page fetching (default: true)"),
        enable_reasoning: z.boolean().optional().describe("Enable Gemma 4 thinking/reasoning mode (default: false)"),
        reasoning_effort: z.enum(["low", "medium", "high"]).optional().describe("Reasoning effort level if enabled"),
      },
      async ({ prompt, system, enable_tools, enable_reasoning, reasoning_effort }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, prompt.length);
          const useTools = enable_tools !== false;
          const reasoningEffort = enable_reasoning ? (reasoning_effort || "medium") : "none";

          const result = await askCerebras(this.env, {
            prompt,
            system,
            tools: useTools ? tools : undefined,
            toolExecutor: useTools ? toolExecutor : undefined,
            reasoningEffort,
          });

          let response = result.content;
          let redacted = false;
          if ((this.env.GUARD_ASK_LOCAL ?? "true") !== "false") {
            const scan = guard.scan(response);
            response = scan.redactedText;
            redacted = !scan.clean;
          }
          await recordUsage(
            this.env.DB,
            sub,
            1,
            result.usage?.total_tokens || estimateTokens(prompt, system, response),
          );
          return ok({
            ...formatCerebrasResult({ ...result, content: response }),
            redacted,
          });
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(e instanceof SubAgentUnavailableError ? e.message : `ask_cerebras failed: ${String(e)}`);
        }
      },
    );

    this.server.tool(
      "ask_cerebras_batch",
      "Run MANY independent tasks on Gemma 4 31B AT ONCE, in parallel — leveraging " +
        "Cerebras speed for massive throughput. Pass a list of prompts in `tasks`. " +
        "Each result carries its index and speed metrics.",
      {
        tasks: z.array(z.string()).describe("List of prompts to run in parallel"),
        system: z.string().optional().describe("Shared system prompt for all tasks"),
        enable_tools: z.boolean().optional().describe("Let Gemma use web search (default: true)"),
      },
      async ({ tasks, system, enable_tools }) => {
        const sub = this.tenantId();
        const c = caps(this.env);
        if (tasks.length === 0) return err("tasks is empty.");
        if (tasks.length > c.maxBatch) {
          return err(`Too many tasks (${tasks.length}; max ${c.maxBatch}). Split into smaller batches.`);
        }
        if (tasks.some((t) => t.length > c.maxPromptChars)) {
          return err(`One task is too large (limit ${c.maxPromptChars} chars).`);
        }
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, 0);
          const useTools = enable_tools !== false;
          const settled = await askMany(this.env, tasks, {
            system,
            tools: useTools ? tools : undefined,
            toolExecutor: useTools ? toolExecutor : undefined,
          });
          const guardOn = (this.env.GUARD_ASK_LOCAL ?? "true") !== "false";
          let totalTokens = 0;
          let okCount = 0;
          const results = settled.map((r, index) => {
            if (r.status !== "fulfilled") {
              return { index, response: "", error: r.reason instanceof Error ? r.reason.message : String(r.reason) };
            }
            let response = r.value.content;
            let redacted = false;
            if (guardOn) {
              const scan = guard.scan(response);
              response = scan.redactedText;
              redacted = !scan.clean;
            }
            totalTokens += r.value.usage?.total_tokens || estimateTokens(tasks[index], system, response);
            okCount++;
            return {
              index,
              response,
              redacted,
              tokens_per_second: r.value.timeInfo?.tokens_per_second
                ? Math.round(r.value.timeInfo.tokens_per_second)
                : undefined,
            };
          });
          await recordUsage(this.env.DB, sub, okCount, totalTokens);
          return ok({ model: "gemma-4-31b", count: tasks.length, results });
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`ask_cerebras_batch failed: ${String(e)}`);
        }
      },
    );

    // ---- Web search (direct, without agentic loop) ----------------------------

    this.server.tool(
      "web_search",
      "Search the web for current information using Gemma 4 on Cerebras. " +
        "Sends the query to Gemma with web search tools — it autonomously searches, " +
        "reads pages, and synthesizes an answer. Powered by Cerebras speed for near-instant results.",
      {
        query: z.string().describe("What to search for"),
        detailed: z.boolean().optional().describe("Request a more detailed/thorough answer (default: false)"),
      },
      async ({ query, detailed }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, query.length);
          const systemPrompt = detailed
            ? "You are a thorough research assistant. Search the web, read relevant pages, and provide a comprehensive answer with sources."
            : "You are a fast research assistant. Search the web and provide a concise, accurate answer with key sources.";

          const result = await askCerebras(this.env, {
            prompt: query,
            system: systemPrompt,
            tools,
            toolExecutor,
          });

          await recordUsage(
            this.env.DB,
            sub,
            1,
            result.usage?.total_tokens || estimateTokens(query, systemPrompt, result.content),
          );
          return ok(formatCerebrasResult(result));
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`web_search failed: ${String(e)}`);
        }
      },
    );

    // ---- Multi-agent orchestration (Track 1 money shot) ----------------------

    this.server.tool(
      "orchestrate",
      "Spin up a multi-agent Gemma 4 swarm: a planner decomposes your goal into parallel " +
        "subtasks, dispatches each to a specialist role (researcher, coder, critic, writer, " +
        "analyzer, security_reviewer, perf_reviewer, style_reviewer), then a synthesizer " +
        "merges everything into a final answer. All specialists run in parallel on Cerebras — " +
        "5 agents finish faster than one GPU call. Returns the plan, every agent's output, " +
        "the final answer, and parallel-speedup metrics.",
      {
        goal: z.string().describe("The complex goal to break down and execute"),
        enable_tools: z.boolean().optional().describe("Let specialists use web search (default: true)"),
      },
      async ({ goal, enable_tools }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, goal.length);
          const result = await orchestrate(this.env, goal, enable_tools !== false);
          await recordUsage(this.env.DB, sub, result.agent_runs.length + 2, estimateTokens(JSON.stringify(result)));
          return ok(result);
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`orchestrate failed: ${String(e)}`);
        }
      },
    );

    this.server.tool(
      "research_swarm",
      "Fan out a complex research question to multiple Gemma 4 research agents in parallel — " +
        "each with web search — then synthesize their findings. A decomposer agent first breaks " +
        "the question into 3–5 focused subqueries, then N research agents tackle them " +
        "simultaneously on Cerebras, and a synthesizer combines results with citations.",
      {
        question: z.string().describe("The research question to investigate"),
      },
      async ({ question }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, question.length);
          const result = await researchSwarm(this.env, question);
          await recordUsage(this.env.DB, sub, result.findings.length + 2, estimateTokens(JSON.stringify(result)));
          return ok(result);
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`research_swarm failed: ${String(e)}`);
        }
      },
    );

    this.server.tool(
      "debate",
      "Stage an adversarial debate between two Gemma 4 agents (pro vs. con) with optional " +
        "multi-round rebuttals, then a judge agent delivers a verdict. Each round runs both " +
        "sides in parallel on Cerebras for speed. Useful for stress-testing arguments, " +
        "decision-making, or generating balanced analyses.",
      {
        topic: z.string().describe("The debate topic or proposition"),
        rounds: z.number().int().min(1).max(3).optional().describe("Number of rebuttal rounds (1-3, default 1)"),
      },
      async ({ topic, rounds }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, topic.length);
          const result = await debate(this.env, topic, rounds || 1);
          await recordUsage(this.env.DB, sub, (rounds || 1) * 2 + 1, estimateTokens(JSON.stringify(result)));
          return ok(result);
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`debate failed: ${String(e)}`);
        }
      },
    );

    this.server.tool(
      "code_crew",
      "Parallel multi-perspective code review: dispatches the same code to security, " +
        "performance, and style reviewer agents simultaneously on Cerebras, then a tech-lead " +
        "synthesizer produces a prioritized punch list. 3× faster than running reviews serially.",
      {
        code: z.string().describe("The code to review"),
        context: z.string().optional().describe("Optional context (language, purpose, etc.)"),
      },
      async ({ code, context }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, code.length);
          const result = await codeCrew(this.env, code, context);
          await recordUsage(this.env.DB, sub, 4, estimateTokens(JSON.stringify(result)));
          return ok(result);
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`code_crew failed: ${String(e)}`);
        }
      },
    );

    this.server.tool(
      "stream_fast",
      "Streaming Gemma 4 call that returns Time To First Token (TTFT) — useful for measuring " +
        "Cerebras' streaming latency advantage. Returns the full response plus ttft_ms.",
      {
        prompt: z.string().describe("The prompt to stream"),
        system: z.string().optional().describe("Optional system prompt"),
      },
      async ({ prompt, system }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, prompt.length);
          const result = await streamWithTTFT(this.env, prompt, system);
          await recordUsage(this.env.DB, sub, 1, result.usage?.total_tokens || estimateTokens(prompt, system, result.content));
          return ok({
            model: "gemma-4-31b",
            response: result.content,
            ttft_ms: result.ttft_ms,
            total_time_ms: result.timeInfo?.total_time ? Math.round(result.timeInfo.total_time * 1000) : undefined,
            tokens_per_second: result.timeInfo?.tokens_per_second,
            usage: result.usage,
          });
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`stream_fast failed: ${String(e)}`);
        }
      },
    );

    // ---- Code execution (E2B sandbox) -----------------------------------------

    this.server.tool(
      "execute_code",
      "Run code in an isolated E2B sandbox and get stdout/stderr back. Python is the " +
        "default; pass language='bash' for shell commands. Sandbox is ephemeral and torn " +
        "down after each call. Use for: verifying calculations, running data transformations, " +
        "testing code snippets, or checking outputs before reporting them.",
      {
        code: z.string().describe("The code to execute"),
        language: z.enum(["python", "bash"]).optional().describe("Language (default: python)"),
      },
      async ({ code, language }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, code.length);
          const result = await executeCode(this.env, code, language || "python");
          await recordUsage(this.env.DB, sub, 1, estimateTokens(code, undefined, result.stdout));
          return ok(result);
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`execute_code failed: ${String(e)}`);
        }
      },
    );

    this.server.tool(
      "code_agent",
      "An autonomous coding agent: Gemma 4 writes code, runs it in an E2B sandbox, sees " +
        "the actual output, and iterates if the result is wrong. Returns the working code, " +
        "every iteration the agent tried, and the verified output. Powered by Cerebras for " +
        "near-instant write-run-debug loops.",
      {
        task: z.string().describe("The coding task or question to solve"),
        max_iterations: z.number().int().min(1).max(5).optional().describe("Max debug iterations (1-5, default 3)"),
      },
      async ({ task, max_iterations }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, task.length);
          const result = await codeAgent(this.env, task, max_iterations || 3);
          await recordUsage(this.env.DB, sub, result.iterations.length + 1, estimateTokens(JSON.stringify(result)));
          return ok(result);
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`code_agent failed: ${String(e)}`);
        }
      },
    );

    this.server.tool(
      "create_artifact",
      "Create a downloadable file artifact from provided content. Use this when the user " +
        "asks for a file, document, CSV, JSON, markdown, code file, script, or other output " +
        "that should be returned as a short download link instead of typed into chat.",
      {
        filename: z.string().describe("Filename to show on download, e.g. report.md or data.csv"),
        content: z.string().describe("The full file content to store"),
        mime_type: z.string().optional().describe("MIME type, e.g. text/markdown; charset=utf-8"),
      },
      async ({ filename, content, mime_type }) => {
        try {
          return ok(
            await saveArtifact(this.env, {
              filename,
              content,
              mimeType: mime_type,
              requestUrl: this.env.PUBLIC_BASE_URL,
            }),
          );
        } catch (e) {
          return err(`create_artifact failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    );

    this.server.tool(
      "generate_artifact",
      "Generate a downloadable file with Gemma 4 on Cerebras. Smart router by filename extension:\n" +
        "  • .pptx / .docx / .xlsx → native OOXML builder (instant, no E2B)\n" +
        "  • text-like (.md, .csv, .json, .html, .svg, .yaml, .xml, .py, .js, .ts, .sql, ...) → Gemma writes content directly\n" +
        "  • binary (.pdf, .png, .jpg, .gif, .webp, .wav, .mp3, .zip, .tar, .gz, .mp4, .webm, .mov) → Gemma writes Python → E2B sandbox → base64 → real binary file\n" +
        "Use this instead of pasting long output into chat. Returns a short download URL and a preview. " +
        "Call list_artifact_formats to see the full supported list.",
      {
        prompt: z.string().describe("Description of the file to generate"),
        filename: z.string().describe("Filename to show on download, e.g. demo-plan.md or output.csv"),
        mime_type: z.string().optional().describe("MIME type, e.g. text/csv; charset=utf-8"),
        use_e2b: z.boolean().optional().describe("Use E2B Python execution to generate the file content"),
      },
      async ({ prompt, filename, mime_type, use_e2b }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, prompt.length);
          const result = await generateArtifact(this.env, {
            prompt,
            filename,
            mimeType: mime_type,
            useE2B: use_e2b === true,
            requestUrl: this.env.PUBLIC_BASE_URL,
          });
          await recordUsage(this.env.DB, sub, 1, estimateTokens(prompt, undefined, result.preview));
          return ok(result);
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`generate_artifact failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    );

    this.server.tool(
      "generate_chart",
      "Generate a real chart image with Gemma 4 + matplotlib via E2B. Pass a description of " +
        "the chart and (optionally) a kind. Returns a download URL for the rendered PNG/SVG/PDF. " +
        "Perfect for data visualizations, dashboards, demo screenshots. Examples: " +
        "'bar chart of Q1-Q4 revenue 120, 150, 175, 210', 'scatter of GDP vs life expectancy for 20 countries'.",
      {
        description: z.string().describe("Plain-English description of the chart and the data"),
        kind: z.enum(["bar", "line", "scatter", "pie", "histogram", "box", "heatmap", "area", "auto"]).optional()
          .describe("Chart type (default: auto — Gemma picks)"),
        filename: z.string().optional().describe("Output filename, e.g. revenue.png (default: chart.png)"),
      },
      async ({ description, kind, filename }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, description.length);
          const result = await generateChart(this.env, {
            description,
            kind,
            filename,
            requestUrl: this.env.PUBLIC_BASE_URL,
          });
          await recordUsage(this.env.DB, sub, 1, estimateTokens(description));
          return ok(result);
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`generate_chart failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    );

    this.server.tool(
      "health_check",
      "Probe every backing provider (Cerebras, Exa, E2B, OpenAI, OpenRouter) in parallel and " +
        "report status + latency. Use as a pre-demo sanity check or when something's misbehaving. " +
        "Reports 'ok' / 'degraded' / 'critical' overall, plus per-provider status.",
      {},
      async () => ok(await healthCheck(this.env)),
    );

    this.server.tool(
      "list_artifact_formats",
      "List every file format `generate_artifact` can produce, grouped by how they're built " +
        "(native fast path vs. E2B Python pipeline) with notes about limitations.",
      {},
      async () => ok(listArtifactFormats()),
    );

    this.server.tool(
      "list_specialists",
      "List the available specialist roles you can dispatch via the `orchestrate` tool, " +
        "with their personas.",
      {},
      async () => ok({ specialists: SPECIALISTS }),
    );

    // ---- Speed benchmark (the hackathon money shot) ---------------------------

    this.server.tool(
      "benchmark_speed",
      "Run the SAME prompt on Cerebras Gemma 4 31B, OpenAI GPT-4o-mini, AND OpenRouter " +
        "(GPU-hosted Gemma 2 27B) in parallel, then report side-by-side latency, tokens/sec, " +
        "and the Cerebras speedup vs. each baseline. The OpenRouter Gemma comparison isolates " +
        "the Cerebras hardware advantage (same model family, different chip). Use this to " +
        "demonstrate Cerebras' ultra-fast inference advantage in demos.",
      {
        prompt: z.string().describe("The prompt to send to both providers"),
      },
      async ({ prompt }) => {
        const sub = this.tenantId();
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, prompt.length);
          const result = await benchmark(this.env, prompt);
          await recordUsage(this.env.DB, sub, 1, estimateTokens(prompt, undefined, JSON.stringify(result)));
          return ok(result);
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`benchmark_speed failed: ${String(e)}`);
        }
      },
    );

    // ---- Vision / multimodal --------------------------------------------------

    this.server.tool(
      "analyze_image",
      "Analyze an image using Gemma 4 31B multimodal capabilities on Cerebras. " +
        "Pass the image as a base64 data URI. Gemma can describe, extract text, " +
        "answer questions about, or analyze images at Cerebras speed.",
      {
        image_data: z.string().describe("Base64 data URI of the image (e.g. data:image/png;base64,...)"),
        prompt: z.string().optional().describe("Question or instruction about the image (default: 'Describe this image in detail')"),
      },
      async ({ image_data, prompt }) => {
        const sub = this.tenantId();
        const userPrompt = prompt || "Describe this image in detail.";
        try {
          await assertWithinCaps(this.env, this.env.DB, sub, userPrompt.length);
          const result = await askCerebras(this.env, {
            prompt: userPrompt,
            images: [image_data],
          });
          await recordUsage(
            this.env.DB,
            sub,
            1,
            result.usage?.total_tokens || estimateTokens(userPrompt, undefined, result.content),
          );
          return ok(formatCerebrasResult(result));
        } catch (e) {
          if (e instanceof CapExceededError) return err(e.message);
          return err(`analyze_image failed: ${String(e)}`);
        }
      },
    );

    // ---- memory ---------------------------------------------------------------

    this.server.tool(
      "list_categories",
      "List all memory categories (tabs), e.g. Health, People, Schedule.",
      {},
      async () => ok({ categories: await mem.listCategories() }),
    );

    if (exposeRaw) {
      this.server.tool(
        "read_records",
        "Read records from a category. Returns column headers and rows.",
        {
          category: z.string(),
          limit: z.number().int().optional(),
          offset: z.number().int().optional(),
        },
        async ({ category, limit, offset }) => {
          try {
            const headers = await mem.getHeaders(category);
            const records = await mem.readRecords(category, limit ?? 50, offset ?? 0);
            return ok({ category, headers, records });
          } catch (e) {
            return err(describeError(e, category, await mem.listCategories()));
          }
        },
      );
    }

    this.server.tool(
      "add_record",
      "Add a new record to a category. fields maps column name -> value.",
      { category: z.string(), fields: z.record(z.string(), z.string()) },
      async ({ category, fields }) => {
        try {
          return ok(await mem.addRecord(category, fields));
        } catch (e) {
          return err(describeError(e, category, await mem.listCategories()));
        }
      },
    );

    this.server.tool(
      "update_record",
      "Update fields of an existing record by record_id.",
      { record_id: z.string(), fields: z.record(z.string(), z.string()) },
      async ({ record_id, fields }) => {
        try {
          return ok(await mem.updateRecord(record_id, fields));
        } catch (e) {
          return err(e instanceof Error ? e.message : `No record found with id '${record_id}'.`);
        }
      },
    );

    if (exposeRaw) {
      this.server.tool(
        "search_memory",
        "Search memory for records containing query (case-insensitive).",
        {
          query: z.string(),
          categories: z.array(z.string()).optional(),
          limit: z.number().int().optional(),
        },
        async ({ query, categories, limit }) =>
          ok({ records: await mem.search(query, categories ?? null, limit ?? 20) }),
      );
    }

    this.server.tool(
      "create_category",
      "Create a new category with the given column headers.",
      { category: z.string(), headers: z.array(z.string()) },
      async ({ category, headers }) => {
        try {
          await mem.createCategory(category, headers);
          return ok({ category, headers });
        } catch (e) {
          return err(e instanceof Error ? e.message : String(e));
        }
      },
    );

    // ---- privacy gateway ------------------------------------------------------

    this.server.tool(
      "sanitized_query",
      "Privacy gateway: answer a question from private memory without exposing raw rows.",
      { question: z.string(), categories: z.array(z.string()).optional() },
      async ({ question, categories }) => {
        try {
          return ok(await sanitizedQuery(this.env, mem, guard, question, categories ?? null));
        } catch (e) {
          return err(`sanitized_query failed: ${String(e)}`);
        }
      },
    );
  }
}

export default new OAuthProvider({
  apiHandlers: {
    "/mcp": SafeAgentMCP.serve("/mcp"),
    "/sse": SafeAgentMCP.serveSSE("/sse"),
  },
  defaultHandler: AuthHandler as never,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
