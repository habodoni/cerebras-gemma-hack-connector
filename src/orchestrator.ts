/**
 * Multi-agent orchestration patterns. All powered by Gemma 4 31B on Cerebras,
 * so spinning up 5 specialists in parallel still finishes faster than one GPU call.
 *
 * Patterns:
 *  - orchestrate: planner → fan-out to specialist roles → synthesizer
 *  - research_swarm: decomposer → N parallel researchers (with web search) → synthesizer
 *  - debate: pro vs con vs judge (with optional multi-round rebuttal)
 *  - code_crew: parallel security + perf + style reviewers + summarizer
 */

import type { Env } from "./types";
import { askCerebras, askCerebrasStream, type ChatResult } from "./subagent";
import { allTools, createToolExecutor } from "./web-search";
import { EXECUTE_CODE_TOOL, createCodeExecTool } from "./code-exec";

// ============================================================================
// Specialist roles — system prompts that shape each Gemma instance into a role.
// ============================================================================

export const SPECIALISTS: Record<string, string> = {
  researcher:
    "You are a research specialist. Use web search aggressively to find current, accurate " +
    "information. Cite sources inline (URL in parentheses). Be concise but complete. " +
    "If asked for facts, verify them via web search before answering.",
  coder:
    "You are an expert software engineer. Write clean, idiomatic, production-ready code. " +
    "Default to the most appropriate language. Include only minimal essential comments. " +
    "Never invent APIs — if unsure, say so.",
  critic:
    "You are a tough but fair critic. Identify weaknesses, edge cases, security issues, " +
    "and assumptions in whatever you're given. Be specific. Three pointed criticisms beat " +
    "ten vague ones.",
  writer:
    "You are a professional writer. Produce clear, well-structured prose with strong " +
    "verbs and no fluff. Match the requested tone and length precisely.",
  analyzer:
    "You are a data analyst. Extract patterns, summarize quantitative findings, surface " +
    "outliers and trends. State your confidence level for each claim.",
  planner:
    "You are a strategic planner. Break complex goals into ordered, actionable steps " +
    "with clear success criteria. Identify dependencies and risks upfront.",
  security_reviewer:
    "You are a security engineer. Audit code/systems for: injection, auth/authz flaws, " +
    "secret leakage, SSRF, XSS, RCE, supply-chain risks. Report severity (CRIT/HIGH/MED/LOW).",
  perf_reviewer:
    "You are a performance engineer. Identify hot paths, O(n²) traps, allocation churn, " +
    "I/O bottlenecks, and missed parallelism. Suggest concrete optimizations.",
  style_reviewer:
    "You are a senior code reviewer focused on style and maintainability. Flag naming, " +
    "structure, abstraction, and readability issues. Reference language idioms.",
  code_executor:
    "You are an executing engineer with a real Python sandbox. Use execute_code aggressively " +
    "to verify ANY claim you'd otherwise have to assume. Run, observe, iterate, then report " +
    "the verified result alongside the code that produced it.",
};

export type SpecialistRole = keyof typeof SPECIALISTS;

// ============================================================================
// Pattern 1: Orchestrate — planner decomposes, specialists execute, synthesizer combines
// ============================================================================

interface Subtask {
  role: string;
  task: string;
}

interface AgentRun {
  role: string;
  task: string;
  response: string;
  ttft_ms?: number;
  total_time_ms?: number;
  tokens_per_second?: number;
  error?: string;
}

export interface OrchestrateResult {
  goal: string;
  plan: Subtask[];
  agent_runs: AgentRun[];
  final_answer: string;
  total_wall_time_ms: number;
  parallel_speedup: string;
  metrics: { planner_ms: number; specialists_ms: number; synthesizer_ms: number };
}

const PLANNER_PROMPT = `You are a multi-agent orchestrator. Given a user goal, decompose it into 2–5 parallel subtasks, each assigned to ONE specialist role.

Available roles: researcher, coder, critic, writer, analyzer, planner, security_reviewer, perf_reviewer, style_reviewer, code_executor.

Output STRICT JSON only — no prose, no markdown fences:
{"subtasks":[{"role":"<role>","task":"<specific instruction to that specialist>"}]}

Rules:
- Each subtask must be self-contained (no dependencies between subtasks — they run in parallel).
- Match roles to the subtask. Don't use 'coder' for a writing task.
- Prefer 3 well-scoped subtasks over 5 redundant ones.`;

const SYNTHESIZER_PROMPT = `You are the synthesizer in a multi-agent system. Given the user's original goal and the responses from several specialist agents, produce a single coherent final answer that addresses the goal.

- Integrate the specialists' work; do not just list it.
- Resolve contradictions explicitly.
- Be direct and complete. No meta-commentary about the process.`;

function extractJSON(text: string): any {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("planner returned no JSON object");
  return JSON.parse(candidate.slice(start, end + 1));
}

async function runSpecialist(env: Env, role: string, task: string, withTools: boolean): Promise<AgentRun> {
  const system = SPECIALISTS[role] || `You are a ${role}. Complete the assigned task precisely.`;
  const t0 = Date.now();

  let tools = withTools ? allTools() : undefined;
  let toolExecutor = withTools ? createToolExecutor(env) : undefined;

  if (role === "code_executor") {
    const codeExec = createCodeExecTool(env);
    tools = [EXECUTE_CODE_TOOL, ...(withTools ? allTools() : [])];
    const webExec = withTools ? createToolExecutor(env) : null;
    toolExecutor = async (name, args) => {
      if (name === "execute_code") return codeExec(args);
      if (webExec) return webExec(name, args);
      return JSON.stringify({ error: `unknown tool ${name}` });
    };
  }

  try {
    const result = await askCerebras(env, {
      prompt: task,
      system,
      tools,
      toolExecutor,
    });
    return {
      role,
      task,
      response: result.content,
      total_time_ms: Date.now() - t0,
      tokens_per_second: result.timeInfo?.tokens_per_second,
    };
  } catch (e) {
    return {
      role,
      task,
      response: "",
      total_time_ms: Date.now() - t0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function orchestrate(env: Env, goal: string, enableTools = true): Promise<OrchestrateResult> {
  const wallStart = Date.now();

  // Step 1: planner decomposes the goal
  const t1 = Date.now();
  const planResult = await askCerebras(env, { prompt: goal, system: PLANNER_PROMPT });
  const plannerMs = Date.now() - t1;

  let subtasks: Subtask[];
  try {
    const parsed = extractJSON(planResult.content);
    subtasks = (parsed.subtasks || []).slice(0, 5).map((s: any) => ({
      role: String(s.role || "researcher"),
      task: String(s.task || ""),
    }));
  } catch {
    subtasks = [{ role: "researcher", task: goal }];
  }
  if (subtasks.length === 0) subtasks = [{ role: "researcher", task: goal }];

  // Step 2: specialists run in PARALLEL on Cerebras
  const t2 = Date.now();
  const agentRuns = await Promise.all(
    subtasks.map((s) => runSpecialist(env, s.role, s.task, enableTools)),
  );
  const specialistsMs = Date.now() - t2;

  // Step 3: synthesizer combines results
  const t3 = Date.now();
  const synthesisInput =
    `ORIGINAL GOAL:\n${goal}\n\n` +
    `SPECIALIST RESPONSES:\n` +
    agentRuns
      .map((r, i) => `[Agent ${i + 1} — ${r.role}]\n${r.error ? `(error: ${r.error})` : r.response}`)
      .join("\n\n");
  const synthResult = await askCerebras(env, { prompt: synthesisInput, system: SYNTHESIZER_PROMPT });
  const synthesizerMs = Date.now() - t3;

  const totalWall = Date.now() - wallStart;
  const sequentialEstimate =
    plannerMs + agentRuns.reduce((a, r) => a + (r.total_time_ms || 0), 0) + synthesizerMs;
  const speedup = (sequentialEstimate / Math.max(totalWall, 1)).toFixed(1);

  return {
    goal,
    plan: subtasks,
    agent_runs: agentRuns,
    final_answer: synthResult.content,
    total_wall_time_ms: totalWall,
    parallel_speedup: `${speedup}x faster than sequential`,
    metrics: { planner_ms: plannerMs, specialists_ms: specialistsMs, synthesizer_ms: synthesizerMs },
  };
}

// ============================================================================
// Pattern 2: Research swarm — fan out research with web search
// ============================================================================

const DECOMPOSER_PROMPT = `You are a research decomposer. Given a complex question, break it into 3–5 focused subqueries that, answered independently, would together fully answer the original question.

Output STRICT JSON only:
{"subqueries":["<subquery 1>","<subquery 2>","..."]}`;

const RESEARCH_SYNTH_PROMPT = `You are a research synthesizer. Combine findings from several parallel research agents into a single comprehensive answer to the original question. Cite sources (URLs) inline. Resolve conflicts. Note any open questions.`;

export interface ResearchSwarmResult {
  question: string;
  subqueries: string[];
  findings: AgentRun[];
  synthesis: string;
  total_wall_time_ms: number;
  parallel_speedup: string;
}

export async function researchSwarm(env: Env, question: string): Promise<ResearchSwarmResult> {
  const wallStart = Date.now();

  const decomp = await askCerebras(env, { prompt: question, system: DECOMPOSER_PROMPT });
  let subqueries: string[];
  try {
    const parsed = extractJSON(decomp.content);
    subqueries = (parsed.subqueries || []).slice(0, 5).map(String);
  } catch {
    subqueries = [question];
  }
  if (subqueries.length === 0) subqueries = [question];

  const findings = await Promise.all(
    subqueries.map((sq) => runSpecialist(env, "researcher", sq, true)),
  );

  const synthInput =
    `ORIGINAL QUESTION:\n${question}\n\n` +
    findings.map((f, i) => `[Research ${i + 1}: ${subqueries[i]}]\n${f.response}`).join("\n\n");
  const synth = await askCerebras(env, { prompt: synthInput, system: RESEARCH_SYNTH_PROMPT });

  const totalWall = Date.now() - wallStart;
  const sequential = findings.reduce((a, r) => a + (r.total_time_ms || 0), 0);
  const speedup = (sequential / Math.max(totalWall, 1)).toFixed(1);

  return {
    question,
    subqueries,
    findings,
    synthesis: synth.content,
    total_wall_time_ms: totalWall,
    parallel_speedup: `${speedup}x faster than sequential`,
  };
}

// ============================================================================
// Pattern 3: Debate — pro vs con vs judge
// ============================================================================

export interface DebateResult {
  topic: string;
  rounds: Array<{ pro: string; con: string }>;
  verdict: string;
  total_wall_time_ms: number;
}

export async function debate(env: Env, topic: string, rounds = 1): Promise<DebateResult> {
  const wallStart = Date.now();
  const proSystem = "You argue the AFFIRMATIVE side. Be persuasive but honest. Use concrete examples and evidence. Keep responses under 200 words.";
  const conSystem = "You argue the NEGATIVE side. Be persuasive but honest. Use concrete examples and evidence. Keep responses under 200 words.";
  const judgeSystem = "You are an impartial judge. After hearing both sides, deliver a verdict explaining which side made the stronger case and why. Be specific about the strongest arguments on each side.";

  const debateRounds: Array<{ pro: string; con: string }> = [];
  let context = `Topic: ${topic}`;

  for (let i = 0; i < rounds; i++) {
    const round = i + 1;
    const proPrompt =
      i === 0
        ? `${context}\n\nMake your opening argument FOR.`
        : `${context}\n\nRound ${round}: rebut the opponent and strengthen your case FOR.`;
    const conPrompt =
      i === 0
        ? `${context}\n\nMake your opening argument AGAINST.`
        : `${context}\n\nRound ${round}: rebut the opponent and strengthen your case AGAINST.`;

    const [pro, con] = await Promise.all([
      askCerebras(env, { prompt: proPrompt, system: proSystem }),
      askCerebras(env, { prompt: conPrompt, system: conSystem }),
    ]);
    debateRounds.push({ pro: pro.content, con: con.content });
    context += `\n\nRound ${round} — PRO:\n${pro.content}\n\nRound ${round} — CON:\n${con.content}`;
  }

  const verdict = await askCerebras(env, {
    prompt: `Topic: ${topic}\n\nDEBATE TRANSCRIPT:\n${debateRounds
      .map((r, i) => `--- Round ${i + 1} ---\nPRO: ${r.pro}\nCON: ${r.con}`)
      .join("\n\n")}\n\nDeliver your verdict.`,
    system: judgeSystem,
  });

  return {
    topic,
    rounds: debateRounds,
    verdict: verdict.content,
    total_wall_time_ms: Date.now() - wallStart,
  };
}

// ============================================================================
// Pattern 4: Code crew — parallel multi-perspective code review
// ============================================================================

export interface CodeCrewResult {
  code_preview: string;
  reviews: Record<string, AgentRun>;
  summary: string;
  total_wall_time_ms: number;
  parallel_speedup: string;
}

export async function codeCrew(env: Env, code: string, context?: string): Promise<CodeCrewResult> {
  const wallStart = Date.now();
  const reviewers: SpecialistRole[] = ["security_reviewer", "perf_reviewer", "style_reviewer"];
  const reviewTask =
    (context ? `Context: ${context}\n\n` : "") +
    `Review the following code from your specialty's perspective:\n\n\`\`\`\n${code}\n\`\`\``;

  const runs = await Promise.all(reviewers.map((r) => runSpecialist(env, r, reviewTask, false)));
  const reviews = Object.fromEntries(reviewers.map((r, i) => [r, runs[i]]));

  const summarySystem =
    "You are a tech lead synthesizing reviewer feedback. Produce a single prioritized punch list of issues (CRIT first), de-duplicating overlapping findings. Note when reviewers disagree.";
  const summaryInput =
    `ORIGINAL CODE:\n\`\`\`\n${code.slice(0, 4000)}\n\`\`\`\n\n` +
    reviewers.map((r, i) => `[${r}]\n${runs[i].response}`).join("\n\n");
  const summary = await askCerebras(env, { prompt: summaryInput, system: summarySystem });

  const totalWall = Date.now() - wallStart;
  const sequential = runs.reduce((a, r) => a + (r.total_time_ms || 0), 0);
  const speedup = (sequential / Math.max(totalWall, 1)).toFixed(1);

  return {
    code_preview: code.slice(0, 200) + (code.length > 200 ? "..." : ""),
    reviews,
    summary: summary.content,
    total_wall_time_ms: totalWall,
    parallel_speedup: `${speedup}x faster than sequential`,
  };
}

// ============================================================================
// Streaming helper for tools that want TTFT metrics
// ============================================================================

export async function streamWithTTFT(env: Env, prompt: string, system?: string): Promise<ChatResult> {
  return askCerebrasStream(env, { prompt, system });
}
