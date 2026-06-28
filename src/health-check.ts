/**
 * Provider health check — probe every backing service and report status.
 * Use as a pre-demo sanity check ("is everything green?") and as a
 * debugging tool if something starts misbehaving.
 */

import type { Env } from "./types";
import { executeCode } from "./code-exec";

interface ProbeResult {
  provider: string;
  status: "ok" | "missing_key" | "error";
  latency_ms?: number;
  detail?: string;
}

const TIMEOUT_MS = 8000;

async function withTimeout<T>(p: Promise<T>): Promise<T> {
  return await Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("probe timeout")), TIMEOUT_MS)),
  ]);
}

async function probeCerebras(env: Env): Promise<ProbeResult> {
  if (!env.CEREBRAS_API_KEY) return { provider: "Cerebras", status: "missing_key" };
  const base = env.CEREBRAS_BASE_URL || "https://api.cerebras.ai/v1";
  const t0 = Date.now();
  try {
    const res = await withTimeout(
      fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.CEREBRAS_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: env.CEREBRAS_MODEL || "gemma-4-31b",
          messages: [{ role: "user", content: "ping" }],
          max_completion_tokens: 4,
        }),
      }),
    );
    const ms = Date.now() - t0;
    if (!res.ok) {
      return { provider: "Cerebras", status: "error", latency_ms: ms, detail: `HTTP ${res.status}: ${(await res.text()).slice(0, 120)}` };
    }
    return { provider: "Cerebras", status: "ok", latency_ms: ms, detail: `model=${env.CEREBRAS_MODEL || "gemma-4-31b"}` };
  } catch (e) {
    return { provider: "Cerebras", status: "error", latency_ms: Date.now() - t0, detail: String(e) };
  }
}

async function probeExa(env: Env): Promise<ProbeResult> {
  if (!env.EXA_API_KEY) return { provider: "Exa", status: "missing_key" };
  const t0 = Date.now();
  try {
    const res = await withTimeout(
      fetch("https://api.exa.ai/search", {
        method: "POST",
        headers: { "x-api-key": env.EXA_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "ping", numResults: 1 }),
      }),
    );
    const ms = Date.now() - t0;
    if (!res.ok) {
      return { provider: "Exa", status: "error", latency_ms: ms, detail: `HTTP ${res.status}` };
    }
    return { provider: "Exa", status: "ok", latency_ms: ms };
  } catch (e) {
    return { provider: "Exa", status: "error", latency_ms: Date.now() - t0, detail: String(e) };
  }
}

async function probeE2B(env: Env): Promise<ProbeResult> {
  if (!env.E2B_API_KEY) return { provider: "E2B", status: "missing_key" };
  const t0 = Date.now();
  try {
    // Real end-to-end probe: create a sandbox and run `echo ok`.
    // This catches both auth failures AND sandbox-routing failures (the issues
    // a fake probe like GET /templates would miss).
    const result = await withTimeout(executeCode(env, "echo ok", "bash"));
    const ms = Date.now() - t0;
    if (result.error || result.exit_code !== 0 || !result.stdout.includes("ok")) {
      return {
        provider: "E2B",
        status: "error",
        latency_ms: ms,
        detail: result.error || `exit ${result.exit_code}: ${result.stderr.slice(0, 100)}`,
      };
    }
    return { provider: "E2B", status: "ok", latency_ms: ms, detail: `sandbox round-trip in ${result.duration_ms}ms` };
  } catch (e) {
    return { provider: "E2B", status: "error", latency_ms: Date.now() - t0, detail: String(e) };
  }
}

async function probeOpenAI(env: Env): Promise<ProbeResult> {
  if (!env.OPENAI_API_KEY) return { provider: "OpenAI", status: "missing_key" };
  const t0 = Date.now();
  try {
    const res = await withTimeout(
      fetch("https://api.openai.com/v1/models", {
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      }),
    );
    const ms = Date.now() - t0;
    if (!res.ok) {
      return { provider: "OpenAI", status: "error", latency_ms: ms, detail: `HTTP ${res.status}` };
    }
    return { provider: "OpenAI", status: "ok", latency_ms: ms };
  } catch (e) {
    return { provider: "OpenAI", status: "error", latency_ms: Date.now() - t0, detail: String(e) };
  }
}

async function probeOpenRouter(env: Env): Promise<ProbeResult> {
  if (!env.OPENROUTER_API_KEY) return { provider: "OpenRouter", status: "missing_key" };
  const t0 = Date.now();
  try {
    const res = await withTimeout(
      fetch("https://openrouter.ai/api/v1/models", {
        headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}` },
      }),
    );
    const ms = Date.now() - t0;
    if (!res.ok) {
      return { provider: "OpenRouter", status: "error", latency_ms: ms, detail: `HTTP ${res.status}` };
    }
    return { provider: "OpenRouter", status: "ok", latency_ms: ms };
  } catch (e) {
    return { provider: "OpenRouter", status: "error", latency_ms: Date.now() - t0, detail: String(e) };
  }
}

export interface HealthReport {
  overall: "ok" | "degraded" | "critical";
  total_probe_time_ms: number;
  providers: ProbeResult[];
  summary: string;
}

export async function healthCheck(env: Env): Promise<HealthReport> {
  const t0 = Date.now();
  const providers = await Promise.all([
    probeCerebras(env),
    probeExa(env),
    probeE2B(env),
    probeOpenAI(env),
    probeOpenRouter(env),
  ]);
  const totalMs = Date.now() - t0;

  const cerebras = providers.find((p) => p.provider === "Cerebras")!;
  const errors = providers.filter((p) => p.status === "error").length;
  const missing = providers.filter((p) => p.status === "missing_key").length;

  let overall: HealthReport["overall"];
  if (cerebras.status !== "ok") overall = "critical"; // Cerebras is non-negotiable
  else if (errors > 0) overall = "degraded";
  else overall = "ok";

  const summary =
    overall === "ok"
      ? `All systems green. ${providers.length - missing} provider(s) reachable in ${totalMs}ms.`
      : overall === "degraded"
        ? `Cerebras OK but ${errors} other provider(s) failing — some tools may degrade.`
        : `CRITICAL: Cerebras is unreachable. Most tools will fail.`;

  return { overall, total_probe_time_ms: totalMs, providers, summary };
}
