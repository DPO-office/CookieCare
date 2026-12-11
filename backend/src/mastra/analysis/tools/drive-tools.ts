import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { makeTraceStep } from "../schemas/trace.js";
import { buildDocument } from "../utils/build-document.js";
import type { LeadContext } from "./lead-tools.js";
import { queuePendingAction } from "./pending-actions.js";

/**
 * The user's connected file store (Google Drive today), as the analysis agent may use it. Implemented outside the
 * analysis module (services/documents/drive-files.ts) over the platform connector layer; faked in tests.
 */
export interface DriveFiles {
  /** Whether the server offers the connector, and whether this user has a working connection. */
  status(userId: string): Promise<{ available: boolean; connected: boolean; account: string | null }>;
  /** Files the app may read whose names contain the words of `query`, newest first. */
  search(userId: string, query: string): Promise<DriveMatch[]>;
  /** Imports one file as an analysis document (same checks and provenance as the import button). */
  importFile(userId: string, ref: string): Promise<{ fileId: string; title: string }>;
}

export interface DriveMatch {
  ref: string;
  name: string;
  modifiedAt: string | null;
}

/** An uploaded file's text, read the same way as a file attached to the message. */
export type ReadUpload = (userId: string, fileId: string) => Promise<{ name: string; mimeType: string | null; text: string;
  pageBreaks?: number[]; links?: { url: string; page: number; anchorText: string }[];
  trackedChanges?: import("../utils/tracked-changes.js").TrackedChange[]; sourceUrl?: string | null } | null>;

/** Drive state for one message. */
export interface DriveTurn {
  files: DriveFiles;
  read: ReadUpload;
  account: string | null;
  /** refs returned by find_drive_files this message → file names. Only these can be added. */
  seen: Map<string, string>;
  /** Session document ids added from Drive this message. */
  added: string[];
  /** Set when a search found nothing: the app then offers the user the Drive picker with this search. */
  pick: { query: string } | null;
}

const MAX_MATCHES = 8;
const MAX_ADDS = 5;

const errorText = (error: unknown) => {
  const code = (error as { code?: string })?.code;
  if (code === "reauth_required" || code === "not_connected") {
    return "Google Drive needs to be reconnected. Tell the user to reconnect it in Settings → Connections.";
  }
  return error instanceof Error ? error.message : "Google Drive could not be reached.";
};

export function createDriveTools(ctx: LeadContext & { drive: DriveTurn }) {
  const drive = ctx.drive;

  const findDriveFiles = createTool({
    id: "find_drive_files",
    description: "Search the user's connected Google Drive for files by name, when the user names a file that is not among the " +
      "session documents. Pass the name as the user wrote it. Only files this app may read are found.",
    inputSchema: z.object({ query: z.string().min(1).max(120).describe("The file name or the words of it, as the user wrote them") }),
    execute: async ({ query }) => {
      let matches: DriveMatch[];
      try {
        matches = (await drive.files.search(ctx.actorId, query)).slice(0, MAX_MATCHES);
      } catch (error) {
        return { error: errorText(error) };
      }
      matches.forEach(match => drive.seen.set(match.ref, match.name));
      if (!matches.length) {
        drive.pick = { query };
        return { matches: [], next: "No file with that name is among the Google Drive files this app can see. The app now shows " +
          "the user a 'Pick from Google Drive' button for this search. Tell them to use it, then send their request again. Do not guess a file." };
      }
      return {
        matches: matches.map(match => ({ ref: match.ref, name: match.name, modified: match.modifiedAt?.slice(0, 10) ?? null })),
        next: "If exactly one file clearly is the one the user named, add it with add_drive_file. If more than one could be, " +
          "ask the user which one (list the names and dates). Never pick between similar files yourself.",
      };
    },
  });

  const addDriveFile = createTool({
    id: "add_drive_file",
    description: "Add a file found by find_drive_files to this session as a document, so it can be read, quoted and checked like an upload.",
    inputSchema: z.object({ ref: z.string().min(1).max(256).describe("The ref of a match from find_drive_files") }),
    execute: async ({ ref }) => {
      const name = drive.seen.get(ref);
      if (!name) return { error: "Use a ref returned by find_drive_files in this message." };
      if (drive.added.length >= MAX_ADDS) return { error: `At most ${MAX_ADDS} Drive files can be added per message.` };
      const stepId = `drive-${ref.slice(0, 16)}`;
      ctx.onTrace?.(makeTraceStep(stepId, `Importing from Google Drive: ${name}`, "running", { stage: "documents" }));
      try {
        const imported = await drive.files.importFile(ctx.actorId, ref);
        const existing = ctx.documents.find(d => d.id === imported.fileId);
        if (existing) {
          ctx.onTrace?.(makeTraceStep(stepId, `Already in this session: ${existing.name}`, "done", { stage: "documents" }));
          return { docId: existing.id, name: existing.name, note: "Already a document in this session." };
        }
        const upload = await drive.read(ctx.actorId, imported.fileId);
        if (!upload) throw new Error("The imported file could not be read.");
        const doc = buildDocument({ id: imported.fileId, sessionId: ctx.sessionId, name: upload.name || imported.title,
          order: Math.max(0, ...ctx.documents.map(d => d.order)) + 1, text: upload.text,
          ...(upload.pageBreaks ? { pageBreaks: upload.pageBreaks } : {}), ...(upload.links ? { links: upload.links } : {}) });
        doc.sourceMimeType = upload.mimeType;
        if (upload.trackedChanges?.length) doc.trackedChanges = upload.trackedChanges;
        if (upload.sourceUrl) doc.sourceUrl = upload.sourceUrl;
        await ctx.store.saveDocument(doc);
        ctx.documents.push(doc);
        drive.added.push(doc.id);
        drive.pick = null;
        ctx.onTrace?.(makeTraceStep(stepId, `Imported from Google Drive: ${doc.name}`, doc.warnings.length ? "warn" : "done", {
          stage: "documents", detail: doc.warnings[0] ?? `${doc.pageBreaks.length || 1} page(s)`,
        }));
        return { docId: doc.id, name: doc.name, blocks: doc.blocks.length, tokens: doc.tokenEstimate, warnings: doc.warnings,
          note: "Added. Read it like any other document before answering." };
      } catch (error) {
        ctx.onTrace?.(makeTraceStep(stepId, `Could not import ${name}`, "warn", { stage: "documents", detail: errorText(error) }));
        return { error: errorText(error) };
      }
    },
  });

  const saveToGoogleDocs = createTool({
    id: "save_to_google_docs",
    description:
      "Propose creating a new Google Doc (or Word/Markdown file) in the user's connected Google Drive from drafted text or a report. " +
      "Requires explicit user approval: this queues an approval card and does NOT write to Google Drive until the user approves.",
    inputSchema: z.object({
      title: z.string().min(1).max(160).describe("Title for the new Google Doc"),
      content: z.string().min(1).max(120_000).describe("Full text or Markdown content to save"),
      convertToGoogleDoc: z.boolean().default(true).describe("Convert into an editable Google Doc (default true)"),
    }),
    execute: async ({ title, content, convertToGoogleDoc }) => {
      const queued = queuePendingAction(ctx, {
        kind: "google-drive",
        connectionId: null,
        appName: "Google Docs",
        toolName: "save_to_google_docs",
        operation: "create",
        destructive: false,
        summary: `Create ${convertToGoogleDoc ? "Google Doc" : "file"}: "${title.trim()}"`,
        args: { title: title.trim(), content, convertToGoogleDoc },
      });
      if (!queued.ok) return { error: queued.error };
      return {
        status: "awaiting_user_approval",
        actionId: queued.action.id,
        summary: queued.action.summary,
        note: "Nothing has been written to Google Drive yet. An approval card is shown to the user. " +
          "Do NOT call save_to_google_docs again; tell the user the document is ready to save once they click Approve.",
      };
    },
  });

  return { find_drive_files: findDriveFiles, add_drive_file: addDriveFile, save_to_google_docs: saveToGoogleDocs };
}

/** What the lead agent is told about Drive this message. */
export function driveNote(status: { available: boolean; connected: boolean; account: string | null } | null): string | null {
  if (!status?.available) return null;
  if (!status.connected) {
    return "Google Drive is not connected. If the user asks for a file from their Drive, tell them to connect it with " +
      "'Add from Google Drive' in the + menu, then ask again.";
  }
  return `The user's Google Drive is connected${status.account ? ` (${status.account})` : ""}. When the user names a file that ` +
    "is not among the session documents, call find_drive_files with the name as they wrote it. Add a match with " +
    "add_drive_file only when exactly one file clearly is the one named; otherwise ask which one. Never guess a file.";
}
