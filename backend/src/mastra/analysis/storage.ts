import type { AnalysisDocument } from "./schemas/document.js";
import type { ComplianceRun, LedgerEntry, LinkedDocument } from "./schemas/ledger.js";
import type { PastedDocMeta, TraceMeta } from "./schemas/trace.js";
import type { Redline } from "./utils/redline.js";
import type { IntakeInput } from "./utils/intake.js";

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
  listIntakeInputs?(sessionId: string): Promise<IntakeInput[]>;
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
  /** Condensed session continuity brief (never holds verbatim legal proof). */
  getSessionMemory(sessionId: string): Promise<SessionMemory | null>;
  saveSessionMemory(memory: SessionMemory): Promise<void>;
  /** What the user fixed for the whole conversation: their side, role, country, strictness (Tier 1-F). */
  getSessionSettings(sessionId: string): Promise<SessionSettings>;
  /** Merges the given fields into the saved settings (null clears a field) and returns the result. */
  saveSessionSettings(sessionId: string, patch: Partial<SessionSettings>): Promise<SessionSettings>;
}

/**
 * Facts that hold for the whole conversation, set by the user in the app or saved by the lead agent when the user
 * says them ("we are the customer"). Every later check and answer uses them unless the user changes them; before
 * this, the side was forgotten between messages (live 2026-12-02: "read from Broadcore's side", then "which side are you on?").
 */
export interface SessionSettings {
  /** The party the user represents, as the document names it. */
  ourSide?: string | null;
  /** The user's role in their own words (customer, supplier, employer…). */
  ourRole?: string | null;
  /** The country or jurisdiction whose law and practice matter for this conversation. */
  country?: string | null;
  strictness?: "lenient" | "standard" | "strict" | null;
  playbookDocId?: string | null;
  /** Who set them last: the user in the app, or the agent from what the user wrote. */
  setBy?: "user" | "agent" | null;
  updatedAt?: string | null;
}

const SETTING_KEYS = ["ourSide", "ourRole", "country", "strictness", "playbookDocId", "setBy", "updatedAt"] as const;

/** The saved settings with a patch applied: undefined keeps a field, null or "" clears it. */
export function mergeSettings(current: SessionSettings, patch: Partial<SessionSettings>): SessionSettings {
  const out: SessionSettings = { ...current };
  for (const key of SETTING_KEYS) {
    if (!(key in patch) || patch[key] === undefined) continue;
    const value = patch[key];
    if (value === null || (typeof value === "string" && !value.trim())) delete out[key];
    else (out as Record<string, unknown>)[key] = typeof value === "string" ? value.trim().slice(0, 200) : value;
  }
  return out;
}

export interface ConversationMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  seq?: number;
  meta?: TraceMeta;
  /** Set on user turns when a large pasted body was saved separately as an AnalysisDocument. */
  pastedDoc?: PastedDocMeta;
}

export interface SessionMemory {
  sessionId: string;
  compactedThroughSeq: number;
  summary: string;
  structured?: Record<string, unknown> | null;
  updatedAt: string;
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
  private msgSeq = new Map<string, number>();
  private memories = new Map<string, SessionMemory>();
  async appendMessage(message: ConversationMessage) {
    const next = (this.msgSeq.get(message.sessionId) ?? 0) + 1;
    const seq = typeof message.seq === "number" && message.seq > 0 ? Math.max(next, message.seq) : next;
    this.msgSeq.set(message.sessionId, seq);
    this.messages.push(structuredClone({ ...message, seq }));
  }
  async listMessages(sessionId: string, limit: number) {
    return this.messages.filter(m => m.sessionId === sessionId).slice(-limit).map(m => structuredClone(m));
  }
  async getSessionMemory(sessionId: string) {
    const mem = this.memories.get(sessionId);
    return mem ? structuredClone(mem) : null;
  }
  async saveSessionMemory(memory: SessionMemory) {
    const existing = this.memories.get(memory.sessionId);
    if (existing && existing.compactedThroughSeq > memory.compactedThroughSeq) return;
    this.memories.set(memory.sessionId, structuredClone(memory));
  }
  private settings = new Map<string, SessionSettings>();
  async getSessionSettings(sessionId: string) { return structuredClone(this.settings.get(sessionId) ?? {}); }
  async saveSessionSettings(sessionId: string, patch: Partial<SessionSettings>) {
    const next = mergeSettings(this.settings.get(sessionId) ?? {}, patch);
    this.settings.set(sessionId, next);
    return structuredClone(next);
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
ALTER TABLE analysis_sessions ADD COLUMN IF NOT EXISTS settings JSONB;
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
CREATE TABLE IF NOT EXISTS analysis_session_memory (
  session_id TEXT PRIMARY KEY REFERENCES analysis_sessions(id) ON DELETE CASCADE,
  compacted_through_seq BIGINT NOT NULL DEFAULT 0,
  summary TEXT NOT NULL,
  structured JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export class PostgresAnalysisStore implements AnalysisStore {
  constructor(private readonly db: Queryable) {}

  async migrate(): Promise<void> {
    for (const statement of ANALYSIS_SCHEMA_SQL.split(";").map(s => s.trim()).filter(Boolean)) await this.db.query(statement);
  }
  /**
   * Runs still marked as working long after their last update were cut off (server restart, crash): they are closed as
   * incomplete with the reason, so no run stays "assessing" for ever. Returns how many were closed.
   */
  async closeStaleRuns(minutes = 30): Promise<number> {
    const { rows } = await this.db.query(`UPDATE analysis_runs SET status = 'incomplete',
        payload = payload || jsonb_build_object('status', 'incomplete', 'stopReason', 'interrupted: the check stopped before it finished',
          'openWork', jsonb_build_array('The check was interrupted before it finished; rules without a result were not checked'))
      WHERE status IN ('created', 'scoping', 'assessing') AND updated_at < now() - ($1::text || ' minutes')::interval
      RETURNING id`, [String(minutes)]);
    return rows.length;
  }
  async createSession(ownerUserId: string) {
    const id = `sess-${crypto.randomUUID()}`;
    await this.db.query("INSERT INTO analysis_sessions (id, owner_user_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [id, ownerUserId]);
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
  async listIntakeInputs(sessionId: string): Promise<IntakeInput[]> {
    const { rows } = await this.db.query(`SELECT jsonb_build_object(
      'id', id, 'name', name, 'pageBreaks', payload->'pageBreaks', 'profile', payload->'profile',
      'references', payload->'references', 'links', payload->'links', 'warnings', payload->'warnings'
    ) AS intake FROM analysis_documents
    WHERE session_id = $1 AND COALESCE(payload->>'fetched', payload->>'derivedFrom') IS NULL ORDER BY ord`, [sessionId]);
    return rows.map(row => parse<IntakeInput>(row.intake));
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
    const storedMeta = message.meta || message.pastedDoc
      ? JSON.stringify({ ...(message.meta ?? {}), ...(message.pastedDoc ? { pastedDoc: message.pastedDoc } : {}) })
      : null;
    await this.db.query("INSERT INTO analysis_messages (session_id, id, role, text, meta, created_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (session_id, id) DO NOTHING",
      [message.sessionId, message.id, message.role, message.text, storedMeta, message.createdAt]);
  }
  async listMessages(sessionId: string, limit: number) {
    const { rows } = await this.db.query(`SELECT seq, id, role, text, meta, created_at FROM (SELECT * FROM analysis_messages WHERE session_id = $1
      ORDER BY seq DESC LIMIT $2) recent ORDER BY seq`, [sessionId, limit]);
    return rows.map(r => {
      const rawMeta = r.meta ? parse<Partial<TraceMeta> & { pastedDoc?: PastedDocMeta }>(r.meta) : null;
      const pastedDoc = rawMeta?.pastedDoc;
      const meta = rawMeta && Array.isArray(rawMeta.traceSteps) ? (rawMeta as TraceMeta) : undefined;
      return {
        id: r.id, sessionId, role: r.role, text: r.text, seq: Number(r.seq),
        ...(meta ? { meta } : {}),
        ...(pastedDoc ? { pastedDoc } : {}),
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      };
    });
  }
  async getSessionMemory(sessionId: string) {
    const { rows } = await this.db.query(
      "SELECT session_id, compacted_through_seq, summary, structured, updated_at FROM analysis_session_memory WHERE session_id = $1",
      [sessionId]);
    const r = rows[0];
    if (!r) return null;
    return {
      sessionId: String(r.session_id),
      compactedThroughSeq: Number(r.compacted_through_seq),
      summary: String(r.summary),
      structured: r.structured ? parse<Record<string, unknown>>(r.structured) : null,
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
  }
  async saveSessionMemory(memory: SessionMemory) {
    await this.db.query(`INSERT INTO analysis_session_memory (session_id, compacted_through_seq, summary, structured, updated_at)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (session_id) DO UPDATE
        SET compacted_through_seq = EXCLUDED.compacted_through_seq,
            summary = EXCLUDED.summary,
            structured = EXCLUDED.structured,
            updated_at = EXCLUDED.updated_at
      WHERE analysis_session_memory.compacted_through_seq <= EXCLUDED.compacted_through_seq`,
    [memory.sessionId, memory.compactedThroughSeq, memory.summary,
      memory.structured ? JSON.stringify(memory.structured) : null, memory.updatedAt]);
  }
  async getSessionSettings(sessionId: string): Promise<SessionSettings> {
    const { rows } = await this.db.query("SELECT settings FROM analysis_sessions WHERE id = $1", [sessionId]);
    return rows[0]?.settings ? parse<SessionSettings>(rows[0].settings) : {};
  }
  async saveSessionSettings(sessionId: string, patch: Partial<SessionSettings>): Promise<SessionSettings> {
    const values = mergeSettings({}, patch);
    const cleared = SETTING_KEYS.filter(key => patch[key] !== undefined && values[key] === undefined);
    const { rows } = await this.db.query(`UPDATE analysis_sessions
      SET settings = (COALESCE(settings, '{}'::jsonb) - $3::text[]) || $2::jsonb
      WHERE id = $1 RETURNING settings`, [sessionId, JSON.stringify(values), cleared]);
    return rows[0]?.settings ? parse<SessionSettings>(rows[0].settings) : {};
  }
}

function parse<T>(payload: unknown): T {
  return (typeof payload === "string" ? JSON.parse(payload) : payload) as T;
}
