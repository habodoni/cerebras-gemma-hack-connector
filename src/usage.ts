/**
 * Per-tenant usage caps (fail-closed). Every Cerebras call is gated:
 * check daily + monthly call/token totals BEFORE calling the model.
 */

import type { Env } from "./types";

export class CapExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CapExceededError";
  }
}

const num = (v: string | undefined, d: number): number => {
  const x = Number(v);
  return Number.isFinite(x) && x > 0 ? x : d;
};

export function caps(env: Env) {
  return {
    dailyCalls: num(env.CAP_DAILY_CALLS, 500),
    monthlyCalls: num(env.CAP_MONTHLY_CALLS, 5000),
    dailyTokens: num(env.CAP_DAILY_TOKENS, 2_000_000),
    monthlyTokens: num(env.CAP_MONTHLY_TOKENS, 20_000_000),
    maxPromptChars: num(env.MAX_PROMPT_CHARS, 24_000),
    maxBatch: num(env.MAX_BATCH_SIZE, 20),
  };
}

export async function ensureUsageSchema(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS usage (
         sub TEXT NOT NULL,
         day TEXT NOT NULL,
         calls INTEGER NOT NULL DEFAULT 0,
         tokens INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (sub, day)
       )`,
    )
    .run();
}

const today = () => new Date().toISOString().slice(0, 10); // YYYY-MM-DD
const monthPrefix = () => new Date().toISOString().slice(0, 7); // YYYY-MM

/** Fail-closed cap check BEFORE a sub-agent call. Throws CapExceededError if over. */
export async function assertWithinCaps(
  env: Env,
  db: D1Database,
  sub: string,
  promptChars: number,
): Promise<void> {
  const c = caps(env);
  if (promptChars > c.maxPromptChars) {
    throw new CapExceededError(
      `Prompt too large (${promptChars} chars; limit ${c.maxPromptChars}). Shorten it or split the task.`,
    );
  }
  await ensureUsageSchema(db);
  const day = await db
    .prepare(`SELECT calls, tokens FROM usage WHERE sub = ? AND day = ?`)
    .bind(sub, today())
    .first<{ calls: number; tokens: number }>();
  const month = await db
    .prepare(
      `SELECT COALESCE(SUM(calls),0) AS calls, COALESCE(SUM(tokens),0) AS tokens
         FROM usage WHERE sub = ? AND day LIKE ?`,
    )
    .bind(sub, `${monthPrefix()}%`)
    .first<{ calls: number; tokens: number }>();

  const dCalls = day?.calls ?? 0;
  const dTokens = day?.tokens ?? 0;
  const mCalls = month?.calls ?? 0;
  const mTokens = month?.tokens ?? 0;

  if (dCalls >= c.dailyCalls) throw new CapExceededError(`Daily request limit reached (${c.dailyCalls}). Resets tomorrow.`);
  if (mCalls >= c.monthlyCalls) throw new CapExceededError(`Monthly request limit reached (${c.monthlyCalls}).`);
  if (dTokens >= c.dailyTokens) throw new CapExceededError(`Daily token limit reached. Resets tomorrow.`);
  if (mTokens >= c.monthlyTokens) throw new CapExceededError(`Monthly token limit reached.`);
}

export async function recordUsage(db: D1Database, sub: string, calls: number, tokens: number): Promise<void> {
  await ensureUsageSchema(db);
  await db
    .prepare(
      `INSERT INTO usage (sub, day, calls, tokens) VALUES (?, ?, ?, ?)
       ON CONFLICT(sub, day) DO UPDATE SET calls = calls + excluded.calls, tokens = tokens + excluded.tokens`,
    )
    .bind(sub, today(), calls, tokens)
    .run();
}

/** Rough token estimate (~4 chars/token) for usage accounting. */
export function estimateTokens(...texts: Array<string | undefined>): number {
  return Math.ceil(texts.reduce((a, t) => a + (t?.length || 0), 0) / 4);
}
