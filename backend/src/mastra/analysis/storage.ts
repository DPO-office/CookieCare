import type { AnalysisDocument } from "./schemas/document.js";
import type { ComplianceRun, LedgerEntry, LinkedDocument } from "./schemas/ledger.js";
import type { TraceMeta } from "./schemas/trace.js";
import type { Redline } from "./utils/redline.js";

function normalizedLinkKey(url: string): string {
  try { const u = new URL(url); u.hash = ""; return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${u.search}`; }
  catch { return url.trim(); }
}

/**
 * Session state the agents reach only through tools: the session's documents in upload order, compliance runs,
 * and the ledger of locked findings. Code owns writes; agents never write the ledger directly.
 */
export interface AnalysisStore {
  createSession(ownerUserId: string): Promise<string>;
  sessionOwner(sessionId: string): Promise<string | null>;
  saveDocument(doc: AnalysisDocument): Promise<void>;
  getDocument(sessionId: string, docId: string): Promise<AnalysisDocument | null>;
  listDocuments(sessionId: string): Promise<AnalysisDocument[]>;
  saveRun(run: ComplianceRun): Promise<void>;
  getRun(sessionId: string, runId: string): Promise<ComplianceRun | null>;
  listRuns(sessionId: string): Promise<ComplianceRun[]>;
  /** Saves fetched and failed link attempts for this session so later turns and runs remember them. */
  saveLinks(sessionId: string, links: LinkedDocument[]): Promise<void>;
  listLinks(sessionId: string): Promise<LinkedDocument[]>;
  /** Suggested changes to a session's documents (proposed by a skill run, verified by code). */
  saveRedline(redline: Redline): Promise<void>;
  listRedlines(sessionId: string, docId?: string): Promise<Redline[]>;
  appendLedger(entry: LedgerEntry): Promise<void>;
  /** Marks an earlier entry superseded when a re-check replaces it. */
  supersede(sessionId: string, entryId: string): Promise<void>;
  listLedger(sessionId: string, filter?: { runId?: string; docId?: string; ruleId?: string; includeSuperseded?: boolean }): Promise<LedgerEntry[]>;
  /** The conversation with the lead agent, so follow-ups ("the previous one", "why is that not met?") have context. */
  appendMessage(message: ConversationMessage): Promise<void>;
  /** The most recent `limit` messages, oldest first. */
  listMessages(sessionId: string, limit: number): Promise<ConversationMessage[]>;
}

export interface ConversationMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  meta?: TraceMeta;
}

export class InMemoryAnalysisStore implements AnalysisStore {
  private sessions = new Map<string, string>();
  private documents = new Map<string, AnalysisDocument>();
  private runs = new Map<string, ComplianceRun>();
  private links = new Map<string, Map<string, LinkedDocument>>();
  private ledger: LedgerEntry[] = [];

  async createSession(ownerUserId: string) {
    const id = `sess-${crypto.randomUUID()}`;
    this.sessions.set(id, ownerUserId);
    return id;
  }
  async sessionOwner(sessionId: string) { return this.sessions.get(sessionId) ?? null; }
  async saveDocument(doc: AnalysisDocument) { this.documents.set(`${doc.sessionId}/${doc.id}`, structuredClone(doc)); }
  async getDocument(sessionId: string, docId: string) {
    const doc = this.documents.get(`${sessionId}/${docId}`);
    return doc ? structuredClone(doc) : null;
  }
  async listDocuments(sessionId: string) {
    return [...this.documents.values()].filter(d => d.sessionId === sessionId).sort((a, b) => a.order - b.order)
      .map(d => structuredClone(d));
  }
  async saveRun(run: ComplianceRun) { this.runs.set(`${run.sessionId}/${run.id}`, structuredClone(run)); }
  async getRun(sessionId: string, runId: string) {
    const run = this.runs.get(`${sessionId}/${runId}`);
    return run ? structuredClone(run) : null;
  }
  async listRuns(sessionId: string) {
    return [...this.runs.values()].filter(r => r.sessionId === sessionId).map(r => structuredClone(r));
  }
  async saveLinks(sessionId: string, links: LinkedDocument[]) {
    let map = this.links.get(sessionId);
    if (!map) { map = new Map(); this.links.set(sessionId, map); }
    for (const link of links) map.set(normalizedLinkKey(link.url), structuredClone(link));
  }
  async listLinks(sessionId: string) {
    const map = this.links.get(sessionId);
    return map ? [...map.values()].map(l => structuredClone(l)) : [];
  }
  private redlines = new Map<string, Redline>();
  async saveRedline(redline: Redline) { this.redlines.set(`${redline.sessionId}/${redline.id}`, structuredClone(redline)); }
  async listRedlines(sessionId: string, docId?: string) {
    return [...this.redlines.values()].filter(r => r.sessionId === sessionId && (!docId || r.docId === docId))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(r => structuredClone(r));
  }
  async appendLedger(entry: LedgerEntry) {
    if (this.ledger.some(e => e.id === entry.id)) throw new Error(`Ledger entry ${entry.id} already exists`);
    this.ledger.push(structuredClone(entry));
  }
  async supersede(sessionId: string, entryId: string) {
    const entry = this.ledger.find(e => e.sessionId === sessionId && e.id === entryId);
    if (entry) entry.status = "superseded";
  }
  async listLedger(sessionId: string, filter: { runId?: string; docId?: string; ruleId?: string; includeSuperseded?: boolean } = {}) {
    return this.ledger.filter(e => e.sessionId === sessionId &&
      (!filter.runId || e.runId === filter.runId) && (!filter.docId || e.documentIds.includes(filter.docId)) &&
      (!filter.ruleId || e.ruleId === filter.ruleId) && (filter.includeSuperseded || e.status !== "superseded"))
      .map(e => structuredClone(e));
  }
  private messages: ConversationMessage[] = [];
  async appendMessage(message: ConversationMessage) { this.messages.push(structuredClone(message)); }
  async listMessages(sessionId: string, limit: number) {
    return this.messages.filter(m => m.sessionId === sessionId).slice(-limit).map(m => structuredClone(m));
  }
}

export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export const ANALYSIS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS analysis_sessions (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS analysis_documents (
  session_id TEXT NOT NULL REFERENCES analysis_sessions(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  ord INTEGER NOT NULL,
  name TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, id)
);
CREATE TABLE IF NOT EXISTS analysis_runs (
  session_id TEXT NOT NULL REFERENCES analysis_sessions(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, id)
);
CREATE TABLE IF NOT EXISTS analysis_ledger (
  session_id TEXT NOT NULL REFERENCES analysis_sessions(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  status TEXT NOT NULL,
  document_ids TEXT[] NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, id)
);
CREATE INDEX IF NOT EXISTS analysis_ledger_run_idx ON analysis_ledger (session_id, run_id);
CREATE TABLE IF NOT EXISTS analysis_messages (
  session_id TEXT NOT NULL REFERENCES analysis_sessions(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  seq BIGSERIAL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  text TEXT NOT NULL,
  meta JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, id)
);
ALTER TABLE analysis_messages ADD COLUMN IF NOT EXISTS meta JSONB;
CREATE INDEX IF NOT EXISTS analysis_messages_seq_idx ON analysis_messages (session_id, seq);
CREATE TABLE IF NOT EXISTS analysis_redlines (
  session_id TEXT NOT NULL REFERENCES analysis_sessions(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, id)
);
CREATE TABLE IF NOT EXISTS analysis_links (
  session_id TEXT NOT NULL REFERENCES analysis_sessions(id) ON DELETE CASCADE,
  url_key TEXT NOT NULL,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, url_key)
);
`;

export class PostgresAnalysisStore implements AnalysisStore {
  constructor(private readonly db: Queryable) {}

  async migrate(): Promise<void> {
    for (const statement of ANALYSIS_SCHEMA_SQL.split(";").map(s => s.trim()).filter(Boolean)) await this.db.query(statement);
  }
  async createSession(ownerUserId: string) {
    const id = `sess-${crypto.randomUUID()}`;
    await this.db.query("INSERT INTO analysis_sessions (id, owner_user_id) VALUES ($1, $2)", [id, ownerUserId]);
    return id;
  }
  async sessionOwner(sessionId: string) {
    const { rows } = await this.db.query("SELECT owner_user_id FROM analysis_sessions WHERE id = $1", [sessionId]);
    return rows[0]?.owner_user_id ?? null;
  }
  async saveDocument(doc: AnalysisDocument) {
    await this.db.query(`INSERT INTO analysis_documents (session_id, id, ord, name, payload) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (session_id, id) DO UPDATE SET payload = EXCLUDED.payload, name = EXCLUDED.name`,
    [doc.sessionId, doc.id, doc.order, doc.name, JSON.stringify(doc)]);
  }
  async getDocument(sessionId: string, docId: string) {
    const { rows } = await this.db.query("SELECT payload FROM analysis_documents WHERE session_id = $1 AND id = $2", [sessionId, docId]);
    return rows[0] ? parse<AnalysisDocument>(rows[0].payload) : null;
  }
  async listDocuments(sessionId: string) {
    const { rows } = await this.db.query("SELECT payload FROM analysis_documents WHERE session_id = $1 ORDER BY ord", [sessionId]);
    return rows.map(r => parse<AnalysisDocument>(r.payload));
  }
  async saveRun(run: ComplianceRun) {
    await this.db.query(`INSERT INTO analysis_runs (session_id, id, status, payload) VALUES ($1, $2, $3, $4)
      ON CONFLICT (session_id, id) DO UPDATE SET status = EXCLUDED.status, payload = EXCLUDED.payload, updated_at = now()`,
    [run.sessionId, run.id, run.status, JSON.stringify(run)]);
  }
  async getRun(sessionId: string, runId: string) {
    const { rows } = await this.db.query("SELECT payload FROM analysis_runs WHERE session_id = $1 AND id = $2", [sessionId, runId]);
    return rows[0] ? parse<ComplianceRun>(rows[0].payload) : null;
  }
  async listRuns(sessionId: string) {
    const { rows } = await this.db.query("SELECT payload FROM analysis_runs WHERE session_id = $1 ORDER BY updated_at", [sessionId]);
    return rows.map(r => parse<ComplianceRun>(r.payload));
  }
  async saveLinks(sessionId: string, links: LinkedDocument[]) {
    for (const link of links) {
      await this.db.query(`INSERT INTO analysis_links (session_id, url_key, payload) VALUES ($1, $2, $3)
        ON CONFLICT (session_id, url_key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
      [sessionId, normalizedLinkKey(link.url), JSON.stringify(link)]);
    }
  }
  async listLinks(sessionId: string) {
    const { rows } = await this.db.query("SELECT payload FROM analysis_links WHERE session_id = $1 ORDER BY updated_at, url_key", [sessionId]);
    return rows.map(r => parse<LinkedDocument>(r.payload));
  }
  async saveRedline(redline: Redline) {
    await this.db.query(`INSERT INTO analysis_redlines (session_id, id, doc_id, status, payload) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (session_id, id) DO UPDATE SET status = EXCLUDED.status, payload = EXCLUDED.payload`,
    [redline.sessionId, redline.id, redline.docId, redline.status, JSON.stringify(redline)]);
  }
  async listRedlines(sessionId: string, docId?: string) {
    const { rows } = await this.db.query(`SELECT payload FROM analysis_redlines WHERE session_id = $1 AND ($2::text IS NULL OR doc_id = $2)
      ORDER BY created_at, id`, [sessionId, docId ?? null]);
    return rows.map(r => parse<Redline>(r.payload));
  }
  async appendLedger(entry: LedgerEntry) {
    await this.db.query(`INSERT INTO analysis_ledger (session_id, id, run_id, rule_id, status, document_ids, payload)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [entry.sessionId, entry.id, entry.runId, entry.ruleId, entry.status, entry.documentIds, JSON.stringify(entry)]);
  }
  async supersede(sessionId: string, entryId: string) {
    await this.db.query(`UPDATE analysis_ledger SET status = 'superseded',
      payload = jsonb_set(payload, '{status}', '"superseded"') WHERE session_id = $1 AND id = $2`, [sessionId, entryId]);
  }
  async listLedger(sessionId: string, filter: { runId?: string; docId?: string; ruleId?: string; includeSuperseded?: boolean } = {}) {
    const { rows } = await this.db.query(`SELECT payload FROM analysis_ledger WHERE session_id = $1
      AND ($2::text IS NULL OR run_id = $2) AND ($3::text IS NULL OR $3 = ANY(document_ids))
      AND ($4::text IS NULL OR rule_id = $4) AND ($5::boolean OR status <> 'superseded') ORDER BY created_at, id`,
    [sessionId, filter.runId ?? null, filter.docId ?? null, filter.ruleId ?? null, filter.includeSuperseded ?? false]);
    return rows.map(r => parse<LedgerEntry>(r.payload));
  }
  async appendMessage(message: ConversationMessage) {
    await this.db.query("INSERT INTO analysis_messages (session_id, id, role, text, meta, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [message.sessionId, message.id, message.role, message.text, message.meta ? JSON.stringify(message.meta) : null, message.createdAt]);
  }
  async listMessages(sessionId: string, limit: number) {
    const { rows } = await this.db.query(`SELECT id, role, text, meta, created_at FROM (SELECT * FROM analysis_messages WHERE session_id = $1
      ORDER BY seq DESC LIMIT $2) recent ORDER BY seq`, [sessionId, limit]);
    return rows.map(r => ({ id: r.id, sessionId, role: r.role, text: r.text,
      ...(r.meta ? { meta: parse<TraceMeta>(r.meta) } : {}),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at) }));
  }
}

function parse<T>(payload: unknown): T {
  return (typeof payload === "string" ? JSON.parse(payload) : payload) as T;
}
