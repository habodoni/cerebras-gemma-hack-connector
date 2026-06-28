/**
 * Cerebras sub-agent — calls Gemma 4 31B via the Cerebras Inference API
 * (OpenAI-compatible chat completions). Supports tool calling with an
 * agentic loop: Gemma can invoke tools (web search, etc.) and we execute
 * them, feeding results back until the model produces a final text answer.
 */

import type { Env } from "./types";

export class SubAgentUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubAgentUnavailableError";
  }
}

export function cerebrasModel(env: Env): string {
  return env.CEREBRAS_MODEL || "gemma-4-31b";
}

// --- tool definitions for the agentic loop -----------------------------------

export interface ToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ToolExecutor = (name: string, args: Record<string, unknown>) => Promise<string>;

// --- resilient HTTP call with agentic tool loop ------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const backoff = (attempt: number) => Math.min(2 ** attempt * 500 + Math.random() * 500, 8000);

type Message = { role: string; content?: string | null; tool_calls?: ToolCall[]; tool_call_id?: string; name?: string };

export interface ChatOpts {
  prompt: string;
  model?: string;
  system?: string;
  retries?: number;
  tools?: ToolDef[];
  toolExecutor?: ToolExecutor;
  images?: string[];
  reasoningEffort?: string;
}

export interface ChatResult {
  content: string;
  timeInfo?: { total_time?: number; tokens_per_second?: number };
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  ttft_ms?: number;
}

export interface StreamChunk {
  delta: string;
  ttft_ms?: number;
}

export interface StreamResult {
  stream: AsyncGenerator<StreamChunk>;
  final: Promise<ChatResult>;
}

export async function askCerebras(env: Env, opts: ChatOpts): Promise<ChatResult> {
  const key = env.CEREBRAS_API_KEY;
  if (!key) {
    throw new SubAgentUnavailableError(
      "CEREBRAS_API_KEY is not set. Run: wrangler secret put CEREBRAS_API_KEY",
    );
  }
  const base = env.CEREBRAS_BASE_URL || "https://api.cerebras.ai/v1";
  const timeoutMs = Number(env.SUB_AGENT_TIMEOUT_MS || 60000);
  const maxRetries = opts.retries ?? 3;
  const model = opts.model || cerebrasModel(env);

  const messages: Message[] = [];
  if (opts.system) messages.push({ role: "system", content: opts.system });

  if (opts.images && opts.images.length > 0) {
    const content: Array<{ type: string; text?: string; image_url?: { url: string } }> = [];
    for (const img of opts.images) {
      content.push({ type: "image_url", image_url: { url: img } });
    }
    content.push({ type: "text", text: opts.prompt });
    messages.push({ role: "user", content: content as any });
  } else {
    messages.push({ role: "user", content: opts.prompt });
  }

  const reasoningEffort = opts.reasoningEffort || env.CEREBRAS_REASONING_EFFORT || "none";
  const maxToolRounds = 5;

  for (let round = 0; round <= maxToolRounds; round++) {
    const body: Record<string, unknown> = { model, messages };
    if (opts.tools && opts.tools.length > 0 && round < maxToolRounds) {
      body.tools = opts.tools;
    }
    if (reasoningEffort !== "none") {
      body.reasoning_effort = reasoningEffort;
    }

    const result = await callCerebrasAPI(base, key, body, timeoutMs, maxRetries);

    const choice = result.choices?.[0];
    if (!choice) throw new SubAgentUnavailableError("Cerebras returned no choices.");

    const msg = choice.message;
    messages.push(msg);

    if (msg.tool_calls && msg.tool_calls.length > 0 && opts.toolExecutor) {
      for (const tc of msg.tool_calls) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.function.arguments);
        } catch {}
        let toolResult: string;
        try {
          toolResult = await opts.toolExecutor(tc.function.name, args);
        } catch (e) {
          toolResult = `Error: ${e instanceof Error ? e.message : String(e)}`;
        }
        messages.push({ role: "tool", tool_call_id: tc.id, content: toolResult });
      }
      continue;
    }

    const content = msg.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new SubAgentUnavailableError("Cerebras returned no content.");
    }
    return {
      content: content.trim(),
      timeInfo: result.time_info,
      usage: result.usage,
    };
  }

  throw new SubAgentUnavailableError("Tool call loop exceeded maximum rounds.");
}

async function callCerebrasAPI(
  base: string,
  key: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  maxRetries: number,
): Promise<any> {
  let attempt = 0;
  while (true) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      clearTimeout(timer);

      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        const ra = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : backoff(attempt));
        attempt++;
        continue;
      }
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new SubAgentUnavailableError(`Cerebras API error ${res.status}: ${errBody.slice(0, 300)}`);
      }
      return await res.json();
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof SubAgentUnavailableError) throw e;
      if (attempt < maxRetries) {
        await sleep(backoff(attempt));
        attempt++;
        continue;
      }
      const aborted = e instanceof Error && e.name === "AbortError";
      throw new SubAgentUnavailableError(
        aborted ? `Cerebras timed out after ${timeoutMs}ms.` : `Could not reach Cerebras: ${String(e)}`,
      );
    }
  }
}

/**
 * Streaming variant — returns first-token latency (TTFT) and the full text.
 * No tool-call support in streaming mode (use askCerebras for that).
 */
export async function askCerebrasStream(env: Env, opts: ChatOpts): Promise<ChatResult> {
  const key = env.CEREBRAS_API_KEY;
  if (!key) throw new SubAgentUnavailableError("CEREBRAS_API_KEY is not set.");
  const base = env.CEREBRAS_BASE_URL || "https://api.cerebras.ai/v1";
  const timeoutMs = Number(env.SUB_AGENT_TIMEOUT_MS || 60000);
  const model = opts.model || cerebrasModel(env);

  const messages: Message[] = [];
  if (opts.system) messages.push({ role: "system", content: opts.system });
  messages.push({ role: "user", content: opts.prompt });

  const body: Record<string, unknown> = { model, messages, stream: true };
  const reasoningEffort = opts.reasoningEffort || env.CEREBRAS_REASONING_EFFORT || "none";
  if (reasoningEffort !== "none") body.reasoning_effort = reasoningEffort;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  let ttft: number | undefined;
  let content = "";
  let usage: ChatResult["usage"];

  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new SubAgentUnavailableError(`Cerebras stream error ${res.status}: ${errText.slice(0, 300)}`);
    }
    if (!res.body) throw new SubAgentUnavailableError("Cerebras returned empty stream body.");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          const parsed = JSON.parse(payload);
          const delta = parsed?.choices?.[0]?.delta?.content;
          if (typeof delta === "string" && delta.length > 0) {
            if (ttft === undefined) ttft = Date.now() - t0;
            content += delta;
          }
          if (parsed?.usage) usage = parsed.usage;
        } catch {}
      }
    }
  } finally {
    clearTimeout(timer);
  }

  const totalMs = Date.now() - t0;
  const completionTokens = usage?.completion_tokens ?? Math.ceil(content.length / 4);
  return {
    content: content.trim(),
    usage,
    ttft_ms: ttft,
    timeInfo: {
      total_time: totalMs / 1000,
      tokens_per_second: totalMs > 0 ? Math.round((completionTokens / totalMs) * 1000) : undefined,
    },
  };
}

/** Run many prompts with bounded concurrency; per-task failures are captured, not thrown. */
export async function askMany(
  env: Env,
  tasks: string[],
  opts: { model?: string; system?: string; tools?: ToolDef[]; toolExecutor?: ToolExecutor },
  concurrency = Number(env.SUB_AGENT_BATCH_CONCURRENCY || 5),
): Promise<PromiseSettledResult<ChatResult>[]> {
  const results: PromiseSettledResult<ChatResult>[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const idx = next++;
      try {
        results[idx] = {
          status: "fulfilled",
          value: await askCerebras(env, {
            prompt: tasks[idx],
            model: opts.model,
            system: opts.system,
            tools: opts.tools,
            toolExecutor: opts.toolExecutor,
          }),
        };
      } catch (e) {
        results[idx] = { status: "rejected", reason: e };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, tasks.length)) }, worker));
  return results;
}
