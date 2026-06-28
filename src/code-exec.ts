/**
 * Code execution via E2B sandboxes.
 *
 * E2B's process service is gRPC over Connect-protocol (not REST). From a
 * Cloudflare Worker we hit it as Connect-streaming HTTP/1.1+JSON:
 *
 *   1. POST https://api.e2b.app/sandboxes  → {sandboxID, envdAccessToken, domain}
 *   2. POST https://49983-{sandboxID}.{domain}/process.Process/Start
 *      Content-Type: application/connect+json
 *      X-Access-Token: <envdAccessToken>
 *      Body: JSON-encoded StartRequest
 *   3. Read Connect-streaming frames: [1-byte flag][4-byte big-endian length][N bytes JSON]
 *   4. DELETE https://api.e2b.app/sandboxes/{sandboxID} to tear down
 */

import type { Env } from "./types";
import type { ToolDef } from "./subagent";
import { askCerebras } from "./subagent";

const E2B_API = "https://api.e2b.app";
const ENVD_PORT = 49983;
const DEFAULT_TEMPLATE = "base"; // standard Python+linux template
const DEFAULT_TIMEOUT_S = 60;

export interface ExecutionResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
  error?: string;
}

interface SandboxCreate {
  sandboxID: string;
  envdAccessToken?: string;
  domain?: string | null;
}

async function createSandbox(apiKey: string): Promise<SandboxCreate> {
  const res = await fetch(`${E2B_API}/sandboxes`, {
    method: "POST",
    headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ templateID: DEFAULT_TEMPLATE, timeout: DEFAULT_TIMEOUT_S }),
  });
  if (!res.ok) {
    throw new Error(`E2B sandbox create failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  return (await res.json()) as SandboxCreate;
}

async function killSandbox(apiKey: string, sandboxID: string): Promise<void> {
  await fetch(`${E2B_API}/sandboxes/${sandboxID}`, {
    method: "DELETE",
    headers: { "X-API-Key": apiKey },
  }).catch(() => {});
}

/**
 * Parse Connect-protocol streaming framing.
 *
 * Each frame: [1-byte flag][4-byte big-endian length][N bytes payload].
 * Flag bit 0x02 set → end-of-stream marker (trailers payload).
 */
async function* readConnectStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ flag: number; payload: any }> {
  const reader = body.getReader();
  const chunks: number[] = [];

  while (true) {
    const { done, value } = await reader.read();
    if (value) for (const b of value) chunks.push(b);

    while (chunks.length >= 5) {
      const flag = chunks[0];
      const length = (chunks[1] << 24) | (chunks[2] << 16) | (chunks[3] << 8) | chunks[4];
      if (chunks.length < 5 + length) break;
      const payloadBytes = new Uint8Array(length);
      for (let i = 0; i < length; i++) payloadBytes[i] = chunks[5 + i];
      chunks.splice(0, 5 + length);
      let payload: any = null;
      if (length > 0) {
        try {
          payload = JSON.parse(new TextDecoder().decode(payloadBytes));
        } catch {
          payload = { raw: new TextDecoder().decode(payloadBytes) };
        }
      }
      yield { flag, payload };
    }

    if (done) break;
  }
}

interface StartResponseEvent {
  event?: {
    start?: { pid?: number };
    data?: { stdout?: string; stderr?: string; pty?: string };
    end?: { exitCode?: number; exited?: boolean; status?: string; error?: string };
    keepalive?: unknown;
  };
}

/**
 * Run code in an E2B sandbox. Supports python and bash.
 */
export async function executeCode(
  env: Env,
  code: string,
  language: "python" | "bash" = "python",
): Promise<ExecutionResult> {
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
  let sandbox: SandboxCreate | null = null;

  try {
    sandbox = await createSandbox(apiKey);
    const accessToken = sandbox.envdAccessToken;
    const domain = sandbox.domain || "e2b.app";
    const url = `https://${ENVD_PORT}-${sandbox.sandboxID}.${domain}/process.Process/Start`;

    const startReq =
      language === "bash"
        ? { process: { cmd: "/bin/sh", args: ["-c", code], envs: {} }, stdin: false }
        : { process: { cmd: "python3", args: ["-c", code], envs: {} }, stdin: false };

    const headers: Record<string, string> = {
      "Content-Type": "application/connect+json",
      "Connect-Protocol-Version": "1",
      Accept: "application/connect+json",
    };
    if (accessToken) headers["X-Access-Token"] = accessToken;

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(startReq),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`envd Start failed (${res.status}): ${txt.slice(0, 200)}`);
    }
    if (!res.body) throw new Error("envd returned empty stream body");

    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    let errorMsg: string | undefined;

    for await (const { flag, payload } of readConnectStream(res.body)) {
      // End-of-stream marker carries trailers; ignore for output assembly.
      if ((flag & 0x02) !== 0) {
        // payload may contain `error` field for Connect errors
        if (payload?.error) errorMsg = String(payload.error.message || JSON.stringify(payload.error));
        break;
      }
      const ev = (payload as StartResponseEvent)?.event;
      if (!ev) continue;
      if (ev.data?.stdout) stdout += ev.data.stdout;
      if (ev.data?.stderr) stderr += ev.data.stderr;
      if (ev.data?.pty) stdout += ev.data.pty;
      if (ev.end) {
        exitCode = ev.end.exitCode ?? exitCode;
        if (ev.end.error) errorMsg = ev.end.error;
      }
    }

    return {
      stdout: stdout.slice(0, 32_000),
      stderr: stderr.slice(0, 8_000),
      exit_code: exitCode,
      duration_ms: Date.now() - t0,
      error: errorMsg,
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
    if (sandbox?.sandboxID) await killSandbox(apiKey, sandbox.sandboxID);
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
      "Run code in an isolated E2B Python sandbox and get stdout/stderr back. The 'code' " +
      "field must be Python source (or shell script if language='bash') — NOT a tool name or " +
      "command name. Use to verify calculations, test snippets, manipulate data, or check " +
      "outputs. Sandbox is ephemeral and torn down after each call.",
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "Python or bash source code to execute (e.g. 'print(2+2)' or 'ls -la')",
        },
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
