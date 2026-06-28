/**
 * Privacy gateway — pull relevant private rows → Gemma 4 summarizes under
 * a redaction prompt → guard scrubs anything missed → only sanitized summary returned.
 */

import type { Env } from "./types";
import type { MemoryStore } from "./memory";
import { OutboundGuard } from "./guard";
import { askCerebras, cerebrasModel, SubAgentUnavailableError } from "./subagent";

const SYSTEM_PROMPT =
  "You are a strict privacy filter. You are given private spreadsheet records and a " +
  "question. Answer the question using ONLY those records, in at most 2-3 short sentences.\n" +
  "RULES:\n" +
  "- NEVER reveal personally identifying or sensitive specifics: full names (a first " +
  "name only is OK if essential), addresses, phone numbers, emails, account or ID " +
  "numbers, exact dates of birth, or precise medical details (diagnoses, medications, " +
  "test values). Generalize instead (e.g. 'stable', 'improving', 'a recent appointment').\n" +
  "- If the records do not contain enough to answer, say so plainly.\n" +
  "- Output only the summary. No preamble, no quoting raw rows, no lists of fields.";

export interface SanitizedAnswer {
  answer: string;
  redacted: boolean;
  blocked_terms: string[];
}

export async function sanitizedQuery(
  env: Env,
  mem: MemoryStore,
  guard: OutboundGuard,
  question: string,
  categories: string[] | null,
): Promise<SanitizedAnswer> {
  const records = await mem.retrieve(question, categories);
  if (records.length === 0) {
    return {
      answer: "No matching records were found in memory for that question.",
      redacted: false,
      blocked_terms: [],
    };
  }

  const serialized = records
    .map(
      (r) =>
        `- [${r.category}] ` +
        Object.entries(r.fields)
          .filter(([, v]) => v)
          .map(([k, v]) => `${k}: ${v}`)
          .join("; "),
    )
    .join("\n");
  const userPrompt = `QUESTION: ${question}\n\nRECORDS:\n${serialized}`;

  const failClosed = (env.GUARD_FAIL_CLOSED ?? "false") === "true";
  let draft: string;
  try {
    const result = await askCerebras(env, {
      prompt: userPrompt,
      model: cerebrasModel(env),
      system: SYSTEM_PROMPT,
    });
    draft = result.content;
  } catch (e) {
    if (e instanceof SubAgentUnavailableError && failClosed) {
      return {
        answer: "[Blocked: the privacy summarizer is unavailable — refusing to answer from raw data.]",
        redacted: true,
        blocked_terms: ["privacy-check-unavailable"],
      };
    }
    throw e;
  }

  const scan = guard.scan(draft);
  return { answer: scan.redactedText, redacted: !scan.clean, blocked_terms: scan.hits };
}
