import { createHash } from "node:crypto";
import type { AgentDocumentEditor, DocumentEditor } from "../../../platform/connectors/index.js";
import { ConnectorError } from "../../../platform/connectors/index.js";
import { applyChangesToDocx, commentText } from "./docx-tracked.js";
import type { TextChange } from "./locate.js";
import { acceptLocated } from "./locate.js";
import { planDocEdits } from "./google-docs-plan.js";
import type { Actor, FileKind, WriteBack, WriteBackStore, WriteMode } from "./store.js";

/** The name on every tracked change, comment and version LORA writes. */
export const AUTHOR = "LORA";

const GOOGLE_DOC = "application/vnd.google-apps.document";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
/** Google Docs comments are one per change; past this, the rest go into one summary comment. */
const MAX_DOC_COMMENTS = 60;

export class WriteBackError extends Error {
  constructor(readonly code: "no_changes" | "not_from_drive" | "unsupported_file" | "not_editable" | "agent_unavailable" | "cannot_share"
    | "nothing_applied" | "not_undoable" | "changed_since", message: string, readonly status = 409) {
    super(message);
  }
}

export interface WriteBackLogger {
  warn(details: Record<string, unknown>, message: string): void;
}

export interface WriteBackDeps {
  store: WriteBackStore;
  /** The suggested changes for one reviewed document, as words to find (see locate.ts). */
  loadChanges(actor: Actor, sessionId: string, docId: string): Promise<{ docName: string; changes: TextChange[] } | null>;
  /** Where the reviewed document was imported from; null for a direct upload. */
  loadSource(actor: Actor, docId: string): Promise<{ connectorId: string; connectionId: string; ref: string } | null>;
  editors(actor: Actor, connectionId: string): Promise<{ editor: DocumentEditor; agent: AgentDocumentEditor | null }>;
  logger: WriteBackLogger;
  now?: () => Date;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Writes a review's suggested changes into the user's own file in Google Drive, after the user asked for it:
 * - Word files: tracked changes and comments by LORA inside the original file, saved as a new revision (the previous
 *   revision is kept forever, and undo restores it).
 * - Google Docs: direct edits and comments made by LORA's own Google account (the file is shared with it for the
 *   length of the edit), so Docs version history and comments say LORA. The Docs API cannot make suggestions.
 * - mode "comment": comments only, the text is not changed.
 * Every change is placed by its exact words in the file as it is now; anything that cannot be placed is reported, not
 * guessed. Writes are guarded by the revision read just before, so nobody's change is overwritten.
 */
export async function applyToDrive(deps: WriteBackDeps, actor: Actor, input: { sessionId: string; docId: string; mode: WriteMode }):
  Promise<WriteBack> {
  const review = await deps.loadChanges(actor, input.sessionId, input.docId);
  if (!review?.changes.length) throw new WriteBackError("no_changes", "There are no suggested changes for this document.", 404);
  const source = await deps.loadSource(actor, input.docId);
  if (!source) {
    throw new WriteBackError("not_from_drive", "This document was not added from Google Drive, so LORA cannot change the original. Download the marked-up copy instead.");
  }
  const { editor, agent } = await deps.editors(actor, source.connectionId);
  const state = await editor.current(source.ref);
  const fileKind: FileKind | null = state.meta.mimeType === GOOGLE_DOC ? "google_doc" : state.meta.mimeType === DOCX ? "docx" : null;
  if (!fileKind) {
    throw new WriteBackError("unsupported_file", `"${state.meta.name}" is not a Google Doc or Word file, so it cannot be edited. Download the marked-up copy instead.`, 415);
  }
  if (!state.canEdit) throw new WriteBackError("not_editable", `You can open "${state.meta.name}" but not edit it in Google Drive.`, 403);
  if (fileKind === "google_doc" && !agent) {
    throw new WriteBackError("agent_unavailable", "Editing Google Docs is not set up on this server yet. Word files in Drive can be edited.", 503);
  }
  if (fileKind === "google_doc" && !state.canShare) {
    throw new WriteBackError("cannot_share", `LORA edits Google Docs with its own account, which needs you to be able to share "${state.meta.name}". Ask its owner for that access.`, 403);
  }

  const record = await deps.store.begin(actor, { sessionId: input.sessionId, docId: input.docId, connectionId: source.connectionId,
    connectorId: source.connectorId, fileRef: source.ref, fileName: state.meta.name, fileKind, mode: input.mode });
  const date = (deps.now ?? (() => new Date()))();
  try {
    if (fileKind === "docx") {
      const head = state.headRevisionId;
      if (!head) throw new ConnectorError("upstream_error", "Google Drive did not report the file's current revision.");
      const original = await editor.download(source.ref);
      const result = await applyChangesToDocx(original, review.changes, { author: AUTHOR, date, mode: input.mode });
      if (!result.applied.length) {
        return await deps.store.update(actor, record.id, { status: "failed", skipped: result.skipped,
          error: "None of the changes could be placed in the file as it is now." });
      }
      // The version before LORA's edit is kept forever: undo restores it, and so can the user from Drive's history.
      await editor.keepRevision(source.ref, head);
      const after = await editor.replaceContent(source.ref, { bytes: result.bytes, mimeType: DOCX, expectedHeadRevisionId: head });
      return await deps.store.update(actor, record.id, { status: "applied", beforeRevision: head, afterRevision: after.headRevisionId,
        undo: { kind: "docx", restoreRevisionId: head }, applied: result.applied, skipped: result.skipped,
        webUrl: after.meta.webUrl ?? state.meta.webUrl });
    }

    return await withAgentAccess(deps, editor, agent!, source.ref, async () => {
      const doc = await agent!.read(source.ref);
      const plan = planDocEdits(doc, review.changes);
      if (!plan.applied.length) {
        return deps.store.update(actor, record.id, { status: "failed", skipped: plan.skipped,
          error: "None of the changes could be placed in the document as it is now." });
      }
      let afterRevision = doc.revisionId;
      if (input.mode === "edit") {
        afterRevision = (await agent!.apply(source.ref, plan.edits, doc.revisionId)).revisionId;
        // Saved before the comments: if commenting fails, the edit can still be undone.
        await deps.store.update(actor, record.id, { beforeRevision: doc.revisionId, afterRevision, applied: plan.applied.map(a => a.change.id),
          skipped: plan.skipped, undo: { kind: "google_doc", inverse: plan.inverse,
            expectedTextSha256: sha256(acceptLocated(doc.text, plan.applied)) } });
      }
      const commentIds = await addDocComments(deps, agent!, source.ref, plan.applied.map(a => a.change), input.mode);
      if (input.mode === "comment" && !commentIds.length) {
        return deps.store.update(actor, record.id, { status: "failed", error: "Google Docs did not accept LORA's comments." });
      }
      return deps.store.update(actor, record.id, { status: "applied", beforeRevision: doc.revisionId, afterRevision,
        applied: plan.applied.map(a => a.change.id), skipped: plan.skipped, commentIds,
        ...(input.mode === "edit" ? {} : { undo: { kind: "google_doc", inverse: [], expectedTextSha256: sha256(doc.text) } }),
        webUrl: state.meta.webUrl });
    });
  } catch (error) {
    await deps.store.update(actor, record.id, { status: "failed", error: errorMessage(error) })
      .catch(storeError => deps.logger.warn({ id: record.id, err: String(storeError) }, "[write-back] could not record failure"));
    throw error;
  }
}

/** Puts the file back as it was before LORA's change, if nobody has changed it since. */
export async function undoWriteBack(deps: WriteBackDeps, actor: Actor, id: string): Promise<WriteBack> {
  const record = await deps.store.claimUndo(actor, id);
  if (!record?.undo) throw new WriteBackError("not_undoable", "This change can no longer be undone here.", 409);
  const changedSince = () => new WriteBackError("changed_since",
    `"${record.fileName}" was changed after LORA's edit, so it was not undone automatically. Restore an earlier version from Google Drive's version history.`);
  try {
    const { editor, agent } = await deps.editors(actor, record.connectionId);
    const undo = record.undo!;
    if (undo.kind === "docx") {
      const state = await editor.current(record.fileRef);
      if (state.headRevisionId !== record.afterRevision) throw changedSince();
      const bytes = await editor.readRevision(record.fileRef, undo.restoreRevisionId);
      await editor.replaceContent(record.fileRef, { bytes, mimeType: DOCX, expectedHeadRevisionId: record.afterRevision! });
    } else {
      if (!agent) throw new WriteBackError("agent_unavailable", "Editing Google Docs is not set up on this server.", 503);
      await withAgentAccess(deps, editor, agent, record.fileRef, async () => {
        const doc = await agent.read(record.fileRef);
        if (undo.inverse.length) {
          // Comments do not change the text; any other edit does, and then the stored positions are no longer safe.
          if (sha256(doc.text) !== undo.expectedTextSha256) throw changedSince();
          await agent.apply(record.fileRef, undo.inverse, doc.revisionId);
        }
        for (const commentId of record.commentIds) {
          await agent.deleteComment(record.fileRef, commentId)
            .catch(error => deps.logger.warn({ id, err: errorMessage(error) }, "[write-back] could not remove a LORA comment"));
        }
      });
    }
    return await deps.store.update(actor, id, { status: "undone", error: null });
  } catch (error) {
    await deps.store.update(actor, id, { status: "applied", error: errorMessage(error) })
      .catch(storeError => deps.logger.warn({ id, err: String(storeError) }, "[write-back] could not record undo failure"));
    throw error;
  }
}

/** Shares the file with LORA's account for the length of `work`, then removes that access again if it was added here. */
async function withAgentAccess<T>(deps: WriteBackDeps, editor: DocumentEditor, agent: AgentDocumentEditor, ref: string, work: () => Promise<T>): Promise<T> {
  const grant = await editor.grantWriter(ref, agent.identityEmail);
  try {
    return await work();
  } finally {
    if (grant.created) {
      await editor.removePermission(ref, grant.permissionId)
        .catch(error => deps.logger.warn({ ref, err: errorMessage(error) }, "[write-back] could not remove LORA's access after editing"));
    }
  }
}

async function addDocComments(deps: WriteBackDeps, agent: AgentDocumentEditor, ref: string, changes: TextChange[], mode: WriteMode): Promise<string[]> {
  const ids: string[] = [];
  const individual = changes.slice(0, MAX_DOC_COMMENTS);
  const rest = changes.slice(MAX_DOC_COMMENTS);
  for (const change of individual) {
    try {
      ids.push((await agent.comment(ref, commentText(change, mode), change.kind === "insert" ? change.anchor ?? undefined : change.deleteText)).commentId);
    } catch (error) {
      deps.logger.warn({ ref, err: errorMessage(error) }, "[write-back] could not add a LORA comment");
    }
  }
  if (rest.length) {
    const summary = rest.map(change => `• ${commentText(change, mode)}`).join("\n");
    try {
      ids.push((await agent.comment(ref, `${rest.length} more changes:\n${summary}`)).commentId);
    } catch (error) {
      deps.logger.warn({ ref, err: errorMessage(error) }, "[write-back] could not add the summary comment");
    }
  }
  return ids;
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
