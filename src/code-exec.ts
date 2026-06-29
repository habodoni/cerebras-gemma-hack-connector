/**
 * E2B execution via the documented @e2b/code-interpreter SDK.
 *
 * The docs use:
 *   const sandbox = await Sandbox.create()
 *   const execution = await sandbox.runCode('print("hello world")')
 *   const bytes = await sandbox.files.read('/path', { format: 'bytes' })
 *
 * We pass apiKey explicitly because Cloudflare Workers secrets are not normal
 * Node process environment variables.
 */

import { Sandbox } from "@e2b/code-interpreter";
import type { Env } from "./types";
import type { ToolDef } from "./subagent";
import { askCerebras } from "./subagent";

const SANDBOX_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 120_000;

export interface ExecutionResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
  error?: string;
}

export interface GeneratedFileResult extends ExecutionResult {
  path?: string;
  bytes?: Uint8Array;
}

async function createSandbox(env: Env): Promise<Sandbox> {
  if (!env.E2B_API_KEY) {
    throw new Error("E2B_API_KEY not configured.");
  }
  return Sandbox.create({
    apiKey: env.E2B_API_KEY,
    timeoutMs: SANDBOX_TIMEOUT_MS,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
  });
}

function executionText(execution: any): { stdout: string; stderr: string; error?: string } {
  const stdout = Array.isArray(execution?.logs?.stdout) ? execution.logs.stdout.join("\n") : "";
  const stderr = Array.isArray(execution?.logs?.stderr) ? execution.logs.stderr.join("\n") : "";
  const error = execution?.error
    ? `${execution.error.name || "Error"}: ${execution.error.value || execution.error.message || ""}`.trim()
    : undefined;
  return { stdout, stderr, error };
}

export async function executeCode(
  env: Env,
  code: string,
  language: "python" | "bash" = "python",
): Promise<ExecutionResult> {
  const t0 = Date.now();
  let sandbox: Sandbox | null = null;
  try {
    sandbox = await createSandbox(env);
    const execution = await sandbox.runCode(code, {
      language,
      timeoutMs: REQUEST_TIMEOUT_MS,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
    });
    const text = executionText(execution);
    return {
      stdout: text.stdout.slice(0, 32_000),
      stderr: text.stderr.slice(0, 8_000),
      exit_code: text.error ? 1 : 0,
      duration_ms: Date.now() - t0,
      error: text.error,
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
    if (sandbox) await sandbox.kill().catch(() => {});
  }
}

export async function runPythonAndReadFile(
  env: Env,
  code: string,
  outputPath: string,
): Promise<GeneratedFileResult> {
  const t0 = Date.now();
  let sandbox: Sandbox | null = null;
  try {
    sandbox = await createSandbox(env);
    const execution = await sandbox.runCode(code, {
      language: "python",
      timeoutMs: REQUEST_TIMEOUT_MS,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
    });
    const text = executionText(execution);
    if (text.error) {
      return {
        stdout: text.stdout,
        stderr: text.stderr,
        exit_code: 1,
        duration_ms: Date.now() - t0,
        error: text.error,
      };
    }

    const bytes = (await sandbox.files.read(outputPath, {
      format: "bytes",
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
    })) as Uint8Array;

    return {
      stdout: text.stdout.slice(0, 32_000),
      stderr: text.stderr.slice(0, 8_000),
      exit_code: 0,
      duration_ms: Date.now() - t0,
      path: outputPath,
      bytes,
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
    if (sandbox) await sandbox.kill().catch(() => {});
  }
}

export const EXECUTE_CODE_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "execute_code",
    description:
      "Run Python or bash in an isolated E2B sandbox and return stdout/stderr. Use only " +
      "when real execution is needed to verify a calculation, transformation, or snippet.",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "Python or bash source code to execute" },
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
    return JSON.stringify(await executeCode(env, code, language));
  };
}

const CODER_SYSTEM =
  "You are an expert software engineer with access to a real Python execution sandbox. " +
  "Write code, run it via execute_code, observe the real output, and iterate if needed. " +
  "Trust the sandbox over assumptions. Present the final code and verified output.";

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

