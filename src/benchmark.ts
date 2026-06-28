/**
 * 3-way speed comparison: Cerebras Gemma 4 vs. OpenAI GPT-4o-mini vs.
 * OpenRouter (a GPU-hosted Gemma instance for apples-to-apples).
 * Demonstrates Cerebras' inference speed advantage in the demo video.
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
  speedup_vs_openai?: string;
  speedup_vs_openrouter?: string;
  summary: string;
}

async function timeOpenAI(env: Env, prompt: string): Promise<ProviderResult> {
  const key = env.OPENAI_API_KEY;
  if (!key) {
    return {
      provider: "OpenAI (GPU)",
      model: "gpt-4o-mini",
      response: "",
      total_time_ms: 0,
      error: "OPENAI_API_KEY not configured",
    };
  }
  const t0 = Date.now();
  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: prompt }] }),
    });
    const elapsed = Date.now() - t0;
    if (!res.ok) {
      return {
        provider: "OpenAI (GPU)",
        model: "gpt-4o-mini",
        response: "",
        total_time_ms: elapsed,
        error: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`,
      };
    }
    const data = (await res.json()) as any;
    const completion = data?.usage?.completion_tokens || 0;
    return {
      provider: "OpenAI (GPU)",
      model: "gpt-4o-mini",
      response: data?.choices?.[0]?.message?.content || "",
      total_time_ms: elapsed,
      tokens_per_second: completion > 0 ? Math.round((completion / elapsed) * 1000) : undefined,
      total_tokens: data?.usage?.total_tokens,
    };
  } catch (e) {
    return {
      provider: "OpenAI (GPU)",
      model: "gpt-4o-mini",
      response: "",
      total_time_ms: Date.now() - t0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

async function timeOpenRouter(env: Env, prompt: string): Promise<ProviderResult> {
  const key = env.OPENROUTER_API_KEY;
  if (!key) {
    return {
      provider: "OpenRouter (GPU Gemma)",
      model: "google/gemma-2-27b-it",
      response: "",
      total_time_ms: 0,
      error: "OPENROUTER_API_KEY not configured",
    };
  }
  const t0 = Date.now();
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/habodoni/cerebras-gemma-hack-connector",
        "X-Title": "cerebras-connector",
      },
      body: JSON.stringify({
        model: "google/gemma-2-27b-it",
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const elapsed = Date.now() - t0;
    if (!res.ok) {
      return {
        provider: "OpenRouter (GPU Gemma)",
        model: "google/gemma-2-27b-it",
        response: "",
        total_time_ms: elapsed,
        error: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`,
      };
    }
    const data = (await res.json()) as any;
    const completion = data?.usage?.completion_tokens || 0;
    return {
      provider: "OpenRouter (GPU Gemma)",
      model: "google/gemma-2-27b-it",
      response: data?.choices?.[0]?.message?.content || "",
      total_time_ms: elapsed,
      tokens_per_second: completion > 0 ? Math.round((completion / elapsed) * 1000) : undefined,
      total_tokens: data?.usage?.total_tokens,
    };
  } catch (e) {
    return {
      provider: "OpenRouter (GPU Gemma)",
      model: "google/gemma-2-27b-it",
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
  const [cerebras, openai, openrouter] = await Promise.all([
    timeCerebras(env, prompt),
    timeOpenAI(env, prompt),
    timeOpenRouter(env, prompt),
  ]);

  const fmt = (v: ProviderResult) =>
    `${v.provider}: ${v.error ? `(${v.error})` : `${v.total_time_ms}ms, ${v.tokens_per_second ?? "?"} tok/s`}`;

  let speedupOpenAI: string | undefined;
  let speedupOpenRouter: string | undefined;
  if (!cerebras.error && !openai.error && openai.total_time_ms > 0) {
    speedupOpenAI = `${(openai.total_time_ms / Math.max(cerebras.total_time_ms, 1)).toFixed(1)}x faster than OpenAI`;
  }
  if (!cerebras.error && !openrouter.error && openrouter.total_time_ms > 0) {
    speedupOpenRouter = `${(openrouter.total_time_ms / Math.max(cerebras.total_time_ms, 1)).toFixed(1)}x faster than OpenRouter GPU Gemma`;
  }

  const summary = [fmt(cerebras), fmt(openai), fmt(openrouter)].join(" | ");

  return {
    prompt,
    results: [cerebras, openai, openrouter],
    speedup_vs_openai: speedupOpenAI,
    speedup_vs_openrouter: speedupOpenRouter,
    summary,
  };
}
