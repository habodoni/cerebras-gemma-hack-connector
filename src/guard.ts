/**
 * Outbound redaction guard — the hard backstop (ported from privacy/guard.py).
 *
 * Before any model-generated text is returned, it is scanned against a blocklist
 * (literal keywords + regexes) and any match is replaced with [REDACTED]. Reports
 * LABELS ("keyword:diagnosis", "regex:ssn") — never the raw matched value — so the
 * report itself can't leak what it just removed.
 */

const REDACTION = "[REDACTED]";

// Built-in fallback patterns (label -> source). Always on. Mirrors _BUILTIN_REGEXES.
const BUILTIN_REGEXES: Record<string, string> = {
  ssn: String.raw`\b\d{3}-\d{2}-\d{4}\b`,
  email: String.raw`\b[\w.+-]+@[\w-]+\.[\w.-]+\b`,
  phone: String.raw`\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b`,
  card: String.raw`\b(?:\d[ -]?){13,16}\b`,
};

// Project defaults mirroring config/guard_patterns.example.yaml.
const DEFAULT_KEYWORDS = ["password", "diagnosis"];
const DEFAULT_EXTRA_REGEXES: Record<string, string> = {
  us_ssn: String.raw`\b\d{3}-\d{2}-\d{4}\b`,
  mrn: String.raw`\bMRN[-:\s]?\d{6,}\b`,
  card16: String.raw`\b\d{16}\b`,
};

export interface ScanResult {
  clean: boolean;
  hits: string[];
  redactedText: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class OutboundGuard {
  private keywords: string[];
  private regexSources: Record<string, string>;

  constructor(
    keywords: string[] = DEFAULT_KEYWORDS,
    extraRegexes: Record<string, string> = DEFAULT_EXTRA_REGEXES,
  ) {
    this.keywords = keywords;
    this.regexSources = { ...BUILTIN_REGEXES, ...extraRegexes };
  }

  /** Redact matches. clean=true only when nothing matched. */
  scan(text: string): ScanResult {
    const hits: string[] = [];
    let out = text;

    // Keywords: literal, case-insensitive (matches Python re.escape + IGNORECASE).
    for (const kw of this.keywords) {
      if (!kw) continue;
      const re = new RegExp(escapeRegExp(kw), "gi");
      const replaced = out.replace(re, REDACTION);
      if (replaced !== out) {
        hits.push(`keyword:${kw}`);
        out = replaced;
      }
    }

    // Regexes: case-sensitive, as in the Python guard (compiled without IGNORECASE).
    for (const [label, source] of Object.entries(this.regexSources)) {
      let re: RegExp;
      try {
        re = new RegExp(source, "g");
      } catch {
        continue; // skip invalid pattern, never throw
      }
      const replaced = out.replace(re, REDACTION);
      if (replaced !== out) {
        hits.push(`regex:${label}`);
        out = replaced;
      }
    }

    return { clean: hits.length === 0, hits, redactedText: out };
  }
}
