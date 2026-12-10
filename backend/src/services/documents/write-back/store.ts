import { randomUUID } from "node:crypto";
import type { NativeTextEdit } from "../../../platform/connectors/index.js";
import type { SkippedChange } from "./locate.js";

/**
 * The record of every change LORA wrote into a user's file: what was applied and skipped, the revision before and
 * after, and how to undo it. One apply or undo per file at a time (a unique index over in-progress rows).
 */
export const WRITE_BACK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS document_write_backs (
  id               VARCHAR(64)  PRIMARY KEY,
  user_id          VARCHAR(255) NOT NULL,
  session_id       VARCHAR(255) NOT NULL,
  doc_id           VARCHAR(255) NOT NULL,
  connection_id    VARCHAR(64)  NOT NULL,
  connector_id     VARCHAR(64)  NOT NULL,
  file_ref         VARCHAR(255) NOT NULL,
  file_name        TEXT         NOT NULL,
  file_kind        VARCHAR(16)  NOT NULL CHECK (file_kind IN ('docx', 'google_doc')),
  mode             VARCHAR(16)  NOT NULL CHECK (mode IN ('edit', 'comment')),
  status           VARCHAR(16)  NOT NULL CHECK (status IN ('applying', 'applied', 'failed', 'undoing', 'undone')),
  before_revision  TEXT,
  after_revision   TEXT,
  undo             JSONB,
  applied          JSONB        NOT NULL DEFAULT '[]'::jsonb,
  skipped          JSONB        NOT NULL DEFAULT '[]'::jsonb,
  comment_ids      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  error            TEXT,
  web_url          TEXT,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS document_write_backs_doc_idx ON document_write_backs (user_id, session_id, doc_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS document_write_backs_one_in_progress
  ON document_write_backs (connector_id, file_ref) WHERE status IN ('applying', 'undoing');

ALTER TABLE document_write_backs ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_write_backs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS document_write_backs_owner ON document_write_backs;
CREATE POLICY document_write_backs_owner ON document_write_backs
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));
`;

export async function applyWriteBackSchema(client: { query(sql: string): Promise<unknown> }): Promise<void> {
  await client.query(WRITE_BACK_SCHEMA_SQL);
}

export type WriteBackStatus = "applying" | "applied" | "failed" | "undoing" | "undone";
export type FileKind = "docx" | "google_doc";
export type WriteMode = "edit" | "comment";

export type UndoPlan =
  /** expectedTextSha256: the document's text right after LORA's edit; undo runs only while it still reads exactly so. */
  | { kind: "google_doc"; inverse: NativeTextEdit[]; expectedTextSha256: string }
  | { kind: "docx"; restoreRevisionId: string };

export interface WriteBack {
  id: string;
  userId: string;
  sessionId: string;
  docId: string;
  connectionId: string;
  connectorId: string;
  fileRef: string;
  fileName: string;
  fileKind: FileKind;
  mode: WriteMode;
  status: WriteBackStatus;
  beforeRevision: string | null;
  afterRevision: string | null;
  undo: UndoPlan | null;
  applied: string[];
  skipped: SkippedChange[];
  commentIds: string[];
  error: string | null;
  webUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export type NewWriteBack = Pick<WriteBack, "sessionId" | "docId" | "connectionId" | "connectorId" | "fileRef" | "fileName"
  | "fileKind" | "mode">;
export type WriteBackPatch = Partial<Pick<WriteBack, "status" | "beforeRevision" | "afterRevision" | "undo" | "applied" | "skipped"
  | "commentIds" | "error" | "webUrl">>;

/** Another apply or undo is running on the same file. */
export class WriteBackBusyError extends Error {
  constructor() {
    super("LORA is already changing this file. Wait for that to finish, then try again.");
  }
}

export interface Actor { userId: string; role: string }

export interface WriteBackStore {
  /** Records an apply as in progress; throws WriteBackBusyError when the file is already being changed. */
  begin(actor: Actor, input: NewWriteBack): Promise<WriteBack>;
  update(actor: Actor, id: string, patch: WriteBackPatch): Promise<WriteBack>;
  get(actor: Actor, id: string): Promise<WriteBack | null>;
  latestForDoc(actor: Actor, sessionId: string, docId: string): Promise<WriteBack | null>;
  /** applied → undoing, atomically; null if it is not (or no longer) undoable. Busy if the file is being changed. */
  claimUndo(actor: Actor, id: string): Promise<WriteBack | null>;
}

/** In-progress rows older than this were interrupted (a crash or restart) and no longer block the file. */
export const STALE_AFTER_MS = 10 * 60_000;

export class MemoryWriteBackStore implements WriteBackStore {
  private rows = new Map<string, WriteBack>();
  constructor(private readonly now: () => number = Date.now) {}

  async begin(actor: Actor, input: NewWriteBack): Promise<WriteBack> {
    const stamp = new Date(this.now()).toISOString();
    for (const row of this.rows.values()) {
      if (row.connectorId !== input.connectorId || row.fileRef !== input.fileRef || !["applying", "undoing"].includes(row.status)) continue;
      if (this.now() - Date.parse(row.updatedAt) > STALE_AFTER_MS && row.userId === actor.userId) {
        Object.assign(row, { status: row.status === "undoing" ? "applied" : "failed", error: "Interrupted", updatedAt: stamp });
      } else {
        throw new WriteBackBusyError();
      }
    }
    const row: WriteBack = { ...input, userId: actor.userId, id: `wb_${randomUUID()}`, status: "applying", beforeRevision: null, afterRevision: null,
      undo: null, applied: [], skipped: [], commentIds: [], error: null, webUrl: null, createdAt: stamp, updatedAt: stamp };
    this.rows.set(row.id, row);
    return structuredClone(row);
  }

  async update(actor: Actor, id: string, patch: WriteBackPatch): Promise<WriteBack> {
    const row = this.rows.get(id);
    if (!row || row.userId !== actor.userId) throw new Error("Write-back not found");
    Object.assign(row, patch, { updatedAt: new Date(this.now()).toISOString() });
    return structuredClone(row);
  }

  async get(actor: Actor, id: string): Promise<WriteBack | null> {
    const row = this.rows.get(id);
    return row && row.userId === actor.userId ? structuredClone(row) : null;
  }

  async latestForDoc(actor: Actor, sessionId: string, docId: string): Promise<WriteBack | null> {
    const rows = [...this.rows.values()].filter(r => r.userId === actor.userId && r.sessionId === sessionId && r.docId === docId);
    rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return rows[0] ? structuredClone(rows[0]) : null;
  }

  async claimUndo(actor: Actor, id: string): Promise<WriteBack | null> {
    const row = this.rows.get(id);
    if (!row || row.userId !== actor.userId || row.status !== "applied") return null;
    const busy = [...this.rows.values()].some(r => r.id !== id && r.connectorId === row.connectorId && r.fileRef === row.fileRef
      && ["applying", "undoing"].includes(r.status));
    if (busy) throw new WriteBackBusyError();
    return this.update(actor, id, { status: "undoing", error: null });
  }
}

interface Row {
  id: string; user_id: string; session_id: string; doc_id: string; connection_id: string; connector_id: string; file_ref: string;
  file_name: string; file_kind: FileKind; mode: WriteMode; status: WriteBackStatus; before_revision: string | null;
  after_revision: string | null; undo: UndoPlan | null; applied: string[]; skipped: SkippedChange[]; comment_ids: string[];
  error: string | null; web_url: string | null; created_at: Date; updated_at: Date;
}

const fromRow = (r: Row): WriteBack => ({
  id: r.id, userId: r.user_id, sessionId: r.session_id, docId: r.doc_id, connectionId: r.connection_id, connectorId: r.connector_id,
  fileRef: r.file_ref, fileName: r.file_name, fileKind: r.file_kind, mode: r.mode, status: r.status, beforeRevision: r.before_revision,
  afterRevision: r.after_revision, undo: r.undo, applied: r.applied ?? [], skipped: r.skipped ?? [], commentIds: r.comment_ids ?? [],
  error: r.error, webUrl: r.web_url, createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
});

type Tx = <T>(actor: Actor, fn: (client: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> }) => Promise<T>) => Promise<T>;

const isUniqueViolation = (error: unknown) => (error as { code?: string } | null)?.code === "23505";

export class PgWriteBackStore implements WriteBackStore {
  constructor(private readonly tx: Tx) {}

  async begin(actor: Actor, input: NewWriteBack): Promise<WriteBack> {
    try {
      return await this.tx(actor, async client => {
        await client.query(`UPDATE document_write_backs
            SET status = CASE WHEN status = 'undoing' THEN 'applied' ELSE 'failed' END, error = 'Interrupted', updated_at = NOW()
          WHERE connector_id = $1 AND file_ref = $2 AND status IN ('applying', 'undoing') AND updated_at < NOW() - ($3 || ' milliseconds')::interval`,
        [input.connectorId, input.fileRef, String(STALE_AFTER_MS)]);
        const { rows } = await client.query(`INSERT INTO document_write_backs
            (id, user_id, session_id, doc_id, connection_id, connector_id, file_ref, file_name, file_kind, mode, status)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'applying') RETURNING *`,
        [`wb_${randomUUID()}`, actor.userId, input.sessionId, input.docId, input.connectionId, input.connectorId, input.fileRef,
          input.fileName, input.fileKind, input.mode]);
        return fromRow(rows[0]);
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new WriteBackBusyError();
      throw error;
    }
  }

  async update(actor: Actor, id: string, patch: WriteBackPatch): Promise<WriteBack> {
    const columns: Record<keyof WriteBackPatch, string> = { status: "status", beforeRevision: "before_revision", afterRevision: "after_revision",
      undo: "undo", applied: "applied", skipped: "skipped", commentIds: "comment_ids", error: "error", webUrl: "web_url" };
    const json = new Set(["undo", "applied", "skipped", "commentIds"]);
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [key, value] of Object.entries(patch) as Array<[keyof WriteBackPatch, unknown]>) {
      if (value === undefined) continue;
      params.push(json.has(key) ? JSON.stringify(value) : value);
      sets.push(`${columns[key]} = $${params.length}${json.has(key) ? "::jsonb" : ""}`);
    }
    return this.tx(actor, async client => {
      const { rows } = await client.query(`UPDATE document_write_backs SET ${[...sets, "updated_at = NOW()"].join(", ")} WHERE id = $1 RETURNING *`, params);
      if (!rows[0]) throw new Error("Write-back not found");
      return fromRow(rows[0]);
    });
  }

  async get(actor: Actor, id: string): Promise<WriteBack | null> {
    return this.tx(actor, async client => {
      const { rows } = await client.query("SELECT * FROM document_write_backs WHERE id = $1", [id]);
      return rows[0] ? fromRow(rows[0]) : null;
    });
  }

  async latestForDoc(actor: Actor, sessionId: string, docId: string): Promise<WriteBack | null> {
    return this.tx(actor, async client => {
      const { rows } = await client.query(`SELECT * FROM document_write_backs WHERE user_id = $1 AND session_id = $2 AND doc_id = $3
        ORDER BY created_at DESC LIMIT 1`, [actor.userId, sessionId, docId]);
      return rows[0] ? fromRow(rows[0]) : null;
    });
  }

  async claimUndo(actor: Actor, id: string): Promise<WriteBack | null> {
    try {
      return await this.tx(actor, async client => {
        const { rows } = await client.query(`UPDATE document_write_backs SET status = 'undoing', error = NULL, updated_at = NOW()
          WHERE id = $1 AND status = 'applied' RETURNING *`, [id]);
        return rows[0] ? fromRow(rows[0]) : null;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new WriteBackBusyError();
      throw error;
    }
  }
}
