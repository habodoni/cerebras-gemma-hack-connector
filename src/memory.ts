/**
 * The spreadsheet "brain", ported from memory/excel.py onto D1 (Cloudflare SQLite).
 *
 *   tabs  -> `categories(name, headers)`        headers is a JSON array of column names
 *   rows  -> `records(id, category, fields)`    fields is a JSON object {column: value}
 *
 * Record ids are "{category}:{rowid}" (e.g. "Health:3"), matching the Python adapter's
 * opaque-address contract so the MCP tool surface is unchanged.
 */

export type Fields = { [key: string]: string };

export interface MemRecord {
  id: string;
  category: string;
  fields: Fields;
}

export class CategoryNotFoundError extends Error {
  constructor(category: string) {
    super(`Category '${category}' not found`);
    this.name = "CategoryNotFoundError";
  }
}

export class RecordNotFoundError extends Error {
  constructor(recordId: string) {
    super(`Record '${recordId}' not found`);
    this.name = "RecordNotFoundError";
  }
}

// Mirrors DEFAULT_CATEGORIES in config.py.
export const DEFAULT_CATEGORIES: Record<string, string[]> = {
  Memory: ["Date", "Event", "Summary", "Details"],
  People: ["Name", "Relation", "Notes"],
  Health: ["Person", "Date", "Note"],
  Schedule: ["Date", "Event", "Details"],
};

// Stopwords for token-based retrieval (sanitizer). Mirrors sanitizer.py _STOPWORDS.
const STOPWORDS = new Set([
  "the", "and", "for", "are", "was", "how", "does", "did", "you", "your", "with",
  "what", "when", "where", "which", "that", "this", "have", "has", "any", "about",
  "from", "into", "over", "okay", "doing", "show", "tell", "give", "get",
]);

interface Row {
  id: number;
  category: string;
  fields: string;
}

function rowToRecord(row: Row): MemRecord {
  return {
    id: `${row.category}:${row.id}`,
    category: row.category,
    fields: JSON.parse(row.fields) as Fields,
  };
}

function parseRowId(recordId: string): number {
  const tail = recordId.includes(":") ? recordId.slice(recordId.lastIndexOf(":") + 1) : recordId;
  const n = Number.parseInt(tail, 10);
  if (Number.isNaN(n)) throw new RecordNotFoundError(recordId);
  return n;
}

/**
 * The contract both `D1Memory` and `SheetsMemory` satisfy, so the MCP memory tools and the
 * sanitizer are backend-agnostic.
 */
export interface MemoryStore {
  listCategories(): Promise<string[]>;
  getHeaders(category: string): Promise<string[]>;
  createCategory(category: string, headers: string[]): Promise<void>;
  readRecords(category: string, limit?: number, offset?: number): Promise<MemRecord[]>;
  addRecord(category: string, fields: Fields): Promise<MemRecord>;
  updateRecord(recordId: string, fields: Fields): Promise<MemRecord>;
  search(query: string, categories?: string[] | null, limit?: number): Promise<MemRecord[]>;
  get(recordId: string): Promise<MemRecord | null>;
  retrieve(question: string, categories?: string[] | null, cap?: number): Promise<MemRecord[]>;
}

export class D1Memory implements MemoryStore {
  constructor(private db: D1Database) {}

  /** Create tables (idempotent) and seed default categories on first use. */
  async init(): Promise<void> {
    await this.db.batch([
      this.db.prepare(
        `CREATE TABLE IF NOT EXISTS categories (name TEXT PRIMARY KEY, headers TEXT NOT NULL)`,
      ),
      this.db.prepare(
        `CREATE TABLE IF NOT EXISTS records (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           category TEXT NOT NULL,
           fields TEXT NOT NULL
         )`,
      ),
    ]);

    const countRow = await this.db
      .prepare(`SELECT COUNT(*) AS n FROM categories`)
      .first<{ n: number }>();
    if ((countRow?.n ?? 0) === 0) {
      await this.db.batch(
        Object.entries(DEFAULT_CATEGORIES).map(([name, headers]) =>
          this.db
            .prepare(`INSERT OR IGNORE INTO categories (name, headers) VALUES (?, ?)`)
            .bind(name, JSON.stringify(headers)),
        ),
      );
    }
  }

  async listCategories(): Promise<string[]> {
    const { results } = await this.db
      .prepare(`SELECT name FROM categories ORDER BY name`)
      .all<{ name: string }>();
    return results.map((r) => r.name);
  }

  async getHeaders(category: string): Promise<string[]> {
    const row = await this.db
      .prepare(`SELECT headers FROM categories WHERE name = ?`)
      .bind(category)
      .first<{ headers: string }>();
    if (!row) throw new CategoryNotFoundError(category);
    return JSON.parse(row.headers) as string[];
  }

  async createCategory(category: string, headers: string[]): Promise<void> {
    const existing = await this.db
      .prepare(`SELECT 1 FROM categories WHERE name = ?`)
      .bind(category)
      .first();
    if (existing) throw new Error(`Category '${category}' already exists.`);
    await this.db
      .prepare(`INSERT INTO categories (name, headers) VALUES (?, ?)`)
      .bind(category, JSON.stringify(headers))
      .run();
  }

  async readRecords(category: string, limit = 50, offset = 0): Promise<MemRecord[]> {
    await this.assertCategory(category);
    const { results } = await this.db
      .prepare(
        `SELECT id, category, fields FROM records WHERE category = ? ORDER BY id LIMIT ? OFFSET ?`,
      )
      .bind(category, limit, offset)
      .all<Row>();
    return results.map(rowToRecord);
  }

  async addRecord(category: string, fields: Fields): Promise<MemRecord> {
    const headers = await this.getHeaders(category); // throws CategoryNotFoundError if missing
    await this.extendHeaders(category, headers, fields);
    const res = await this.db
      .prepare(`INSERT INTO records (category, fields) VALUES (?, ?)`)
      .bind(category, JSON.stringify(fields))
      .run();
    const rowid = res.meta.last_row_id;
    return { id: `${category}:${rowid}`, category, fields };
  }

  async updateRecord(recordId: string, fields: Fields): Promise<MemRecord> {
    const rowid = parseRowId(recordId);
    const row = await this.db
      .prepare(`SELECT id, category, fields FROM records WHERE id = ?`)
      .bind(rowid)
      .first<Row>();
    if (!row) throw new RecordNotFoundError(recordId);

    const merged: Fields = { ...(JSON.parse(row.fields) as Fields), ...fields };
    await this.db
      .prepare(`UPDATE records SET fields = ? WHERE id = ?`)
      .bind(JSON.stringify(merged), rowid)
      .run();

    const headers = await this.getHeaders(row.category);
    await this.extendHeaders(row.category, headers, fields);
    return { id: `${row.category}:${rowid}`, category: row.category, fields: merged };
  }

  /** Case-insensitive substring match across cell values. */
  async search(query: string, categories: string[] | null = null, limit = 20): Promise<MemRecord[]> {
    const cats = categories && categories.length ? categories : await this.listCategories();
    const q = query.toLowerCase();
    const out: MemRecord[] = [];
    for (const cat of cats) {
      const { results } = await this.db
        .prepare(`SELECT id, category, fields FROM records WHERE category = ? ORDER BY id`)
        .bind(cat)
        .all<Row>();
      for (const row of results) {
        const rec = rowToRecord(row);
        const hay = Object.values(rec.fields).join(" ").toLowerCase();
        if (hay.includes(q)) {
          out.push(rec);
          if (out.length >= limit) return out;
        }
      }
    }
    return out;
  }

  async get(recordId: string): Promise<MemRecord | null> {
    const rowid = parseRowId(recordId);
    const row = await this.db
      .prepare(`SELECT id, category, fields FROM records WHERE id = ?`)
      .bind(rowid)
      .first<Row>();
    return row ? rowToRecord(row) : null;
  }

  /**
   * Token-based retrieval for the sanitizer: a record matches if it contains any
   * meaningful word from the question. Mirrors sanitizer.py _retrieve.
   */
  async retrieve(question: string, categories: string[] | null = null, cap = 50): Promise<MemRecord[]> {
    const tokens = (question.toLowerCase().match(/\w+/g) ?? []).filter(
      (t) => t.length > 2 && !STOPWORDS.has(t),
    );
    const cats = categories && categories.length ? categories : await this.listCategories();
    const found = new Map<string, MemRecord>();
    for (const cat of cats) {
      let rows: Row[];
      try {
        rows = (
          await this.db
            .prepare(`SELECT id, category, fields FROM records WHERE category = ? ORDER BY id`)
            .bind(cat)
            .all<Row>()
        ).results;
      } catch {
        continue;
      }
      for (const row of rows) {
        if (found.size >= cap) break;
        const rec = rowToRecord(row);
        const hay = Object.values(rec.fields).join(" ").toLowerCase();
        if (tokens.length === 0 || tokens.some((t) => hay.includes(t))) {
          found.set(rec.id, rec);
        }
      }
    }
    return [...found.values()];
  }

  private async assertCategory(category: string): Promise<void> {
    const row = await this.db
      .prepare(`SELECT 1 FROM categories WHERE name = ?`)
      .bind(category)
      .first();
    if (!row) throw new CategoryNotFoundError(category);
  }

  /** Unknown field keys add new columns (mirrors Excel adapter behavior). */
  private async extendHeaders(category: string, headers: string[], fields: Fields): Promise<void> {
    const newKeys = Object.keys(fields).filter((k) => !headers.includes(k));
    if (newKeys.length) {
      await this.db
        .prepare(`UPDATE categories SET headers = ? WHERE name = ?`)
        .bind(JSON.stringify([...headers, ...newKeys]), category)
        .run();
    }
  }
}
