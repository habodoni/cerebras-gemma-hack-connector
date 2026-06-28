import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

/** Worker bindings + config. Declared once, shared across modules. */
export interface Env {
  // OAuth state (workers-oauth-provider). Injected helper for auth handlers.
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;

  // Memory + the MCP Durable Object.
  DB: D1Database;
  MCP_OBJECT: DurableObjectNamespace;

  // --- secrets ---
  LOGIN_PASSWORD?: string;
  CEREBRAS_API_KEY: string;
  EXA_API_KEY?: string;
  OPENAI_API_KEY?: string; // optional, benchmark comparison
  OPENROUTER_API_KEY?: string; // optional, benchmark comparison
  E2B_API_KEY?: string; // optional, enables code_execute and code_agent

  // --- sub-agent config ---
  CEREBRAS_BASE_URL?: string;
  CEREBRAS_MODEL?: string;
  SUB_AGENT_TIMEOUT_MS?: string;
  SUB_AGENT_BATCH_CONCURRENCY?: string;
  CEREBRAS_REASONING_EFFORT?: string; // "none" | "low" | "medium" | "high"
  PUBLIC_BASE_URL?: string;

  // --- per-tenant caps (fail-closed) ---
  CAP_DAILY_CALLS?: string;
  CAP_MONTHLY_CALLS?: string;
  CAP_DAILY_TOKENS?: string;
  CAP_MONTHLY_TOKENS?: string;
  MAX_PROMPT_CHARS?: string;
  MAX_BATCH_SIZE?: string;

  // --- privacy ---
  EXPOSE_RAW_MEMORY?: string;
  GUARD_FAIL_CLOSED?: string;
  GUARD_ASK_LOCAL?: string; // "true" (default) to scrub ask_local output
}

export type Props = {
  user?: string;
  sub?: string;
};
