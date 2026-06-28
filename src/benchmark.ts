/**
 * Side-by-side speed comparison: Cerebras Gemma 4 vs. a GPU baseline (OpenAI GPT-4o-mini).
 * Demonstrates the Cerebras inference speed advantage for the hackathon demo.
 */

import type { Env } from "./types";
import { askCerebras } from "./subagent";

interface ProviderResult {
  provider: string;
  model: string;
  response: string;
  total_time_ms: number;
  tokens_per_second?: number;
  total_tokens?: number;
  error?: string;
}

export interface BenchmarkResult {
  prompt: string;
  results: ProviderResult[];
  speedup: string;
  summary: string;
}

async function timeOpenAI(env: Env, prompt: string): Promise<ProviderResult> {
  const key = env.OPENAI_API_KEY;
  if (!key) {
    return {
      provider: "OpenAI (GPU baseline)",
      model: "gpt-4o-mini",
      response: "",
      total_time_ms: 0,
      error: "OPENAI_API_KEY not configured — set it to enable the GPU baseline comparison.",
    };
  }
  const t0 = Date.now();
  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const elapsed = Date.now() - t0;
    if (!res.ok) {
      return {
        provider: "OpenAI (GPU baseline)",
        model: "gpt-4o-mini",
        response: "",
        total_time_ms: elapsed,
        error: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`,
      };
    }
    const data = (await res.json()) as any;
    const content = data?.choices?.[0]?.message?.content || "";
    const completionTokens = data?.usage?.completion_tokens || 0;
    return {
      provider: "OpenAI (GPU baseline)",
      model: "gpt-4o-mini",
      response: content,
      total_time_ms: elapsed,
      tokens_per_second: completionTokens > 0 ? Math.round((completionTokens / elapsed) * 1000) : undefined,
      total_tokens: data?.usage?.total_tokens,
    };
  } catch (e) {
    return {
      provider: "OpenAI (GPU baseline)",
      model: "gpt-4o-mini",
      response: "",
      total_time_ms: Date.now() - t0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

async function timeCerebras(env: Env, prompt: string): Promise<ProviderResult> {
  const t0 = Date.now();
  try {
    const result = await askCerebras(env, { prompt });
    const elapsed = Date.now() - t0;
    return {
      provider: "Cerebras (wafer-scale)",
      model: "gemma-4-31b",
      response: result.content,
      total_time_ms: elapsed,
      tokens_per_second: result.timeInfo?.tokens_per_second
        ? Math.round(result.timeInfo.tokens_per_second)
        : undefined,
      total_tokens: result.usage?.total_tokens,
    };
  } catch (e) {
    return {
      provider: "Cerebras (wafer-scale)",
      model: "gemma-4-31b",
      response: "",
      total_time_ms: Date.now() - t0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function benchmark(env: Env, prompt: string): Promise<BenchmarkResult> {
  const [cerebras, openai] = await Promise.all([timeCerebras(env, prompt), timeOpenAI(env, prompt)]);

  let speedup = "n/a";
  let summary = "";
  if (cerebras.total_time_ms > 0 && openai.total_time_ms > 0 && !openai.error) {
    const ratio = openai.total_time_ms / cerebras.total_time_ms;
    speedup = `${ratio.toFixed(1)}x faster`;
    summary =
      `Cerebras Gemma 4 31B finished in ${cerebras.total_time_ms}ms ` +
      `(${cerebras.tokens_per_second ?? "?"} tok/s), ` +
      `vs. OpenAI GPT-4o-mini in ${openai.total_time_ms}ms ` +
      `(${openai.tokens_per_second ?? "?"} tok/s). ` +
      `Cerebras is ${ratio.toFixed(1)}x faster end-to-end.`;
  } else if (!cerebras.error) {
    summary =
      `Cerebras Gemma 4 31B finished in ${cerebras.total_time_ms}ms ` +
      `(${cerebras.tokens_per_second ?? "?"} tok/s). ` +
      `Baseline comparison unavailable — set OPENAI_API_KEY for side-by-side.`;
  }

  return { prompt, results: [cerebras, openai], speedup, summary };
}
