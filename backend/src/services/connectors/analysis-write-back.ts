import { analysisServices } from "../../mastra/analysis/app/services.js";
import type { Redline } from "../../mastra/analysis/utils/redline.js";
import { connectors, isConnectorError } from "../../platform/connectors/index.js";
import { withTransaction } from "../../utils/dbUtils.js";
import { logger } from "../../utils/logger.js";
import { findDocumentSource } from "../documents/ephemeral-documents.js";
import type { TextChange } from "../documents/write-back/locate.js";
import type { Actor, FileKind, WriteBack, WriteMode } from "../documents/write-back/store.js";
import { PgWriteBackStore } from "../documents/write-back/store.js";
import type { WriteBackDeps } from "../documents/write-back/write-back.js";
import { applyToDrive, undoWriteBack } from "../documents/write-back/write-back.js";

const GOOGLE_DOC = "application/vnd.google-apps.document";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const CONTEXT_CHARS = 120;

/** What the review card shows about writing a document's suggested changes back to Drive. */
export interface WriteBackStatus {
  /** The original can be changed: it came from Drive, is a Word file or Google Doc, and the needed access is set up. */
  available: boolean;
  fileKind: FileKind | null;
  /** Why not, when not available. */
  reason: "not_from_drive" | "unsupported_file" | "not_connected" | "agent_unavailable" | null;
  latest: WriteBackView | null;
}

export interface WriteBackView {
  id: string;
  status: WriteBack["status"];
  mode: WriteMode;
  fileName: string;
  fileKind: FileKind;
  appliedCount: number;
  skipped: Array<{ clauseRef: string; reason: string }>;
  error: string | null;
  webUrl: string | null;
  undoable: boolean;
  updatedAt: string;
}

export const toView = (record: WriteBack): WriteBackView => ({
  id: record.id, status: record.status, mode: record.mode, fileName: record.fileName, fileKind: record.fileKind,
  appliedCount: record.applied.length, skipped: record.skipped.map(s => ({ clauseRef: s.clauseRef, reason: s.reason })),
  error: record.error, webUrl: record.webUrl, undoable: record.status === "applied" && !!record.undo, updatedAt: record.updatedAt,
});

/** A proposed change as words to find in the live file, with the reviewed text around it to tell repeats apart. */
export function toTextChange(text: string, redline: Redline): TextChange {
  return {
    id: redline.id, kind: redline.kind, deleteText: redline.deleteText, insertText: redline.insertText, anchor: redline.anchor,
    before: text.slice(Math.max(0, redline.start - CONTEXT_CHARS), redline.start), after: text.slice(redline.end, redline.end + CONTEXT_CHARS),
    clauseRef: redline.clauseRef, reason: redline.reason,
  };
}

const store = new PgWriteBackStore((actor, fn) => withTransaction(actor.userId, actor.role, fn));

const gatewayFor = async (actor: Actor) => (await connectors()).forActor({ userId: actor.userId, module: "analysis" });

const deps: WriteBackDeps = {
  store,
  logger,
  async loadChanges(actor, sessionId, docId) {
    const { store: analysis } = await analysisServices();
    if (await analysis.sessionOwner(sessionId) !== actor.userId) return null;
    const doc = await analysis.getDocument(sessionId, docId);
    if (!doc) return null;
    const changes = (await analysis.listRedlines(sessionId, docId)).filter(r => r.status === "proposed");
    return { docName: doc.name, changes: changes.map(r => toTextChange(doc.text, r)) };
  },
  async loadSource(actor, docId) {
    const source = await findDocumentSource(actor.userId, actor.role, docId);
    return source ? { connectorId: source.connector, connectionId: source.connectionId, ref: source.ref } : null;
  },
  async editors(actor, connectionId) {
    const gateway = await gatewayFor(actor);
    return { editor: await gateway.documentEditor(connectionId), agent: await gateway.agentEditor(connectionId) };
  },
};

/** Writing an analysis session's suggested changes back into the user's own Drive file. */
export const analysisWriteBack = {
  async status(actor: Actor, sessionId: string, docId: string): Promise<WriteBackStatus> {
    const latest = await store.latestForDoc(actor, sessionId, docId);
    const view = latest ? toView(latest) : null;
    const source = await findDocumentSource(actor.userId, actor.role, docId);
    if (!source) return { available: false, fileKind: null, reason: "not_from_drive", latest: view };
    const fileKind: FileKind | null = source.exportedFrom === GOOGLE_DOC ? "google_doc" : source.mimeType === DOCX ? "docx" : null;
    if (!fileKind) return { available: false, fileKind: null, reason: "unsupported_file", latest: view };
    try {
      const gateway = await gatewayFor(actor);
      if (fileKind === "google_doc" && !(await gateway.agentEditor(source.connectionId))) {
        return { available: false, fileKind, reason: "agent_unavailable", latest: view };
      }
    } catch (error) {
      if (isConnectorError(error)) return { available: false, fileKind, reason: "not_connected", latest: view };
      throw error;
    }
    return { available: true, fileKind, reason: null, latest: view };
  },

  async apply(actor: Actor, sessionId: string, docId: string, mode: WriteMode): Promise<WriteBackView> {
    return toView(await applyToDrive(deps, actor, { sessionId, docId, mode }));
  },

  /** Undo is scoped to the session it was applied from, so a link to another session's change cannot reach it. */
  async undo(actor: Actor, sessionId: string, id: string): Promise<WriteBackView> {
    const record = await store.get(actor, id);
    if (!record || record.sessionId !== sessionId) return Promise.reject(Object.assign(new Error("Not found"), { status: 404 }));
    return toView(await undoWriteBack(deps, actor, id));
  },
};
