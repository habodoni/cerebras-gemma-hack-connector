/**
 * Code execution via E2B sandbox. Gemma 4 writes code, we run it in an
 * isolated E2B sandbox, results flow back. Enables a real "coding agent"
 * pattern: write → execute → debug → fix loop.
 *
 * Uses E2B's REST API directly (no SDK — Cloudflare Workers can't run it).
 */

import type { Env } from "./types";
import type { ToolDef } from "./subagent";
import { askCerebras } from "./subagent";

const E2B_API = "https://api.e2b.dev";
const TEMPLATE_PYTHON = "base"; // E2B default Python sandbox template

export interface ExecutionResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
  error?: string;
}

interface SandboxCreate {
  sandboxID: string;
  clientID?: string;
}

/** Create an ephemeral E2B sandbox. */
async function createSandbox(apiKey: string): Promise<string> {
  const res = await fetch(`${E2B_API}/sandboxes`, {
    method: "POST",
    headers: {
      "X-API-Key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ templateID: TEMPLATE_PYTHON, timeout: 60 }),
  });
  if (!res.ok) {
    throw new Error(`E2B sandbox create failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  const data = (await res.json()) as SandboxCreate;
  return data.sandboxID;
}

/** Tear down a sandbox so we don't leak resources. */
async function killSandbox(apiKey: string, sandboxID: string): Promise<void> {
  await fetch(`${E2B_API}/sandboxes/${sandboxID}`, {
    method: "DELETE",
    headers: { "X-API-Key": apiKey },
  }).catch(() => {});
}

/**
 * Run code in an E2B sandbox. Supports python and bash.
 * Uses the v2 process-exec endpoint which is HTTP-based.
 */
export async function executeCode(env: Env, code: string, language: "python" | "bash" = "python"): Promise<ExecutionResult> {
  const apiKey = env.E2B_API_KEY;
  if (!apiKey) {
    return {
      stdout: "",
      stderr: "",
      exit_code: -1,
      duration_ms: 0,
      error: "E2B_API_KEY not configured — code execution unavailable.",
    };
  }

  const t0 = Date.now();
  let sandboxID: string | null = null;
  try {
    sandboxID = await createSandbox(apiKey);

    const cmd =
      language === "bash"
        ? code
        : `python3 -c ${JSON.stringify(code)}`;

    // E2B's "processes" endpoint runs a command and streams back stdout/stderr.
    const runRes = await fetch(`https://${sandboxID}.e2b.dev/processes`, {
      method: "POST",
      headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ cmd, envs: {} }),
    });

    if (!runRes.ok) {
      throw new Error(`E2B process start failed (${runRes.status}): ${(await runRes.text()).slice(0, 200)}`);
    }

    const runData = (await runRes.json()) as {
      stdout?: string;
      stderr?: string;
      exitCode?: number;
    };

    return {
      stdout: (runData.stdout || "").slice(0, 8000),
      stderr: (runData.stderr || "").slice(0, 4000),
      exit_code: runData.exitCode ?? 0,
      duration_ms: Date.now() - t0,
    };
  } catch (e) {
    return {
      stdout: "",
      stderr: "",
      exit_code: -1,
      duration_ms: Date.now() - t0,
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    if (sandboxID) await killSandbox(apiKey, sandboxID);
  }
}

// ============================================================================
// Tool definition exposed to Gemma in the agentic loop
// ============================================================================

export const EXECUTE_CODE_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "execute_code",
    description:
      "Run code in an isolated E2B sandbox and get stdout/stderr back. Use to verify " +
      "calculations, test snippets, manipulate data, or check outputs. Python is the " +
      "default; pass language='bash' for shell commands. Sandbox is ephemeral.",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "The code to execute" },
        language: { type: "string", enum: ["python", "bash"], description: "Language (default python)" },
      },
      required: ["code"],
    },
  },
};

export function createCodeExecTool(env: Env) {
  return async (args: Record<string, unknown>): Promise<string> => {
    const code = String(args.code || "");
    const language = (args.language === "bash" ? "bash" : "python") as "python" | "bash";
    const result = await executeCode(env, code, language);
    return JSON.stringify(result);
  };
}

// ============================================================================
// code_agent — write → execute → debug loop
// ============================================================================

const CODER_SYSTEM =
  "You are an expert software engineer with access to a real Python execution sandbox. " +
  "When asked to solve a problem, write code, run it via execute_code, observe the actual " +
  "output, and iterate if needed. Trust the sandbox over your assumptions. Once you have a " +
  "working solution, present the final code AND its actual verified output.";

export interface CodeAgentResult {
  task: string;
  iterations: Array<{
    code: string;
    stdout: string;
    stderr: string;
    exit_code: number;
    duration_ms: number;
  }>;
  final_answer: string;
  total_wall_time_ms: number;
  tokens_per_second?: number;
}

export async function codeAgent(env: Env, task: string, maxIterations = 3): Promise<CodeAgentResult> {
  const t0 = Date.now();
  const iterations: CodeAgentResult["iterations"] = [];
  const execTool = createCodeExecTool(env);

  const result = await askCerebras(env, {
    prompt: task,
    system: CODER_SYSTEM,
    tools: [EXECUTE_CODE_TOOL],
    toolExecutor: async (name, args) => {
      if (name !== "execute_code") return JSON.stringify({ error: `unknown tool ${name}` });
      const out = await execTool(args);
      try {
        const parsed = JSON.parse(out);
        iterations.push({
          code: String(args.code || ""),
          stdout: parsed.stdout || "",
          stderr: parsed.stderr || "",
          exit_code: parsed.exit_code ?? -1,
          duration_ms: parsed.duration_ms || 0,
        });
      } catch {}
      return out;
    },
  });

  return {
    task,
    iterations: iterations.slice(0, maxIterations),
    final_answer: result.content,
    total_wall_time_ms: Date.now() - t0,
    tokens_per_second: result.timeInfo?.tokens_per_second,
  };
}
