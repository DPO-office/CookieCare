import { ConnectorError } from "../../core/errors.js";
import type { AgentDocumentEditor, NativeDocText, NativeTextEdit } from "../../core/types.js";
import type { FetchLike } from "../../runtime/http.js";
import { readBodyCapped } from "../../runtime/http.js";
import { GoogleApi } from "./google-api.js";
import { DRIVE_ID } from "./google-drive.js";
import type { ServiceAccountKey } from "./service-account.js";
import { ServiceAccountTokens } from "./service-account.js";

const DOCS_URL = "https://docs.googleapis.com/v1/documents";
const COMMENTS_URL = "https://www.googleapis.com/drive/v3/files";
/** documents: read and edit Docs; drive: comments. A service account only ever reaches files shared with it. */
export const AGENT_SCOPES = ["https://www.googleapis.com/auth/documents", "https://www.googleapis.com/auth/drive"] as const;
const TIMEOUT_MS = 30_000;
/** A Doc's JSON carries every style; large contracts run to several MB. */
const MAX_DOC_JSON_BYTES = 40 * 1024 * 1024;
const MAX_EDITS_PER_CALL = 500;
const MAX_COMMENT_CHARS = 2_000;

interface DocsParagraphElement { startIndex?: number; endIndex?: number; textRun?: { content?: string } }
interface DocsStructuralElement {
  startIndex?: number;
  endIndex?: number;
  paragraph?: { elements?: DocsParagraphElement[] };
  table?: { tableRows?: Array<{ tableCells?: Array<{ content?: DocsStructuralElement[] }> }> };
}
interface DocsDocument { documentId?: string; title?: string; revisionId?: string; body?: { content?: DocsStructuralElement[] } }

/** The visible text of a Doc body (paragraphs and table cells, in reading order) with each character's Docs index. */
export function docText(document: DocsDocument): { text: string; indexOf: number[] } {
  const chars: string[] = [];
  const indexOf: number[] = [];
  const walk = (content: DocsStructuralElement[] | undefined) => {
    for (const element of content ?? []) {
      if (element.paragraph) {
        for (const part of element.paragraph.elements ?? []) {
          const text = part.textRun?.content;
          if (!text || typeof part.startIndex !== "number") continue;
          // Docs indexes count UTF-16 code units, as JavaScript strings do.
          for (let i = 0; i < text.length; i++) { chars.push(text[i]!); indexOf.push(part.startIndex + i); }
        }
      } else if (element.table) {
        for (const row of element.table.tableRows ?? []) for (const cell of row.tableCells ?? []) walk(cell.content);
      }
      // Section breaks and tables of contents carry no editable body text.
    }
  };
  walk(document.body?.content);
  return { text: chars.join(""), indexOf };
}

/**
 * Edits Google Docs as LORA's own Google account (a service account), so Docs version history and comments name LORA.
 * The Docs API cannot create suggestions, so edits are direct; every write names the revision it was computed from.
 */
export class GoogleDocsAgentEditor implements AgentDocumentEditor {
  private readonly api: GoogleApi;
  private readonly tokens: ServiceAccountTokens;

  constructor(options: { key: ServiceAccountKey; fetch: FetchLike; now?: () => number; sleep?: (ms: number) => Promise<void> }) {
    this.tokens = new ServiceAccountTokens({ key: options.key, scopes: AGENT_SCOPES, fetch: options.fetch, now: options.now });
    this.api = new GoogleApi({ token: this.tokens.provider, fetch: options.fetch, sleep: options.sleep,
      refusedMessage: "Google refused LORA's account. An administrator needs to check its key." });
  }

  get identityEmail(): string {
    return this.tokens.email;
  }

  async read(ref: string, options: { signal?: AbortSignal } = {}): Promise<NativeDocText> {
    checkId(ref);
    const tooLarge = () => new ConnectorError("file_too_large", "This Google Doc is too large to edit.");
    const raw = await this.api.call({ method: "GET", idempotent: true, timeoutMs: TIMEOUT_MS, signal: options.signal,
      url: `${DOCS_URL}/${encodeURIComponent(ref)}?fields=${encodeURIComponent("documentId,title,revisionId,body")}` },
      (response, signal) => readBodyCapped(response, MAX_DOC_JSON_BYTES, tooLarge, { callerSignal: options.signal, signal }));
    let document: DocsDocument;
    try {
      document = JSON.parse(raw.toString("utf8")) as DocsDocument;
    } catch (error) {
      throw new ConnectorError("upstream_error", "Google Docs sent a document that could not be read.", { cause: error });
    }
    if (!document.revisionId) throw new ConnectorError("upstream_error", "Google Docs did not say which revision it returned.");
    return { revisionId: document.revisionId, title: document.title ?? "Untitled", ...docText(document) };
  }

  async apply(ref: string, edits: NativeTextEdit[], requiredRevisionId: string): Promise<{ revisionId: string }> {
    checkId(ref);
    if (!edits.length) return { revisionId: requiredRevisionId };
    if (edits.length > MAX_EDITS_PER_CALL) throw new ConnectorError("invalid_request", "Too many changes for one update.");
    const requests = edits.map(edit => {
      if (edit.kind === "delete") {
        if (!(edit.endIndex > edit.startIndex && edit.startIndex >= 1)) throw new ConnectorError("invalid_request", "Invalid range to delete.");
        return { deleteContentRange: { range: { startIndex: edit.startIndex, endIndex: edit.endIndex } } };
      }
      if (!(edit.index >= 1) || !edit.text) throw new ConnectorError("invalid_request", "Invalid insertion.");
      return { insertText: { location: { index: edit.index }, text: edit.text } };
    });
    const result = await this.api.json<{ writeControl?: { requiredRevisionId?: string } }>({ method: "POST", idempotent: false,
      timeoutMs: TIMEOUT_MS, json: { requests, writeControl: { requiredRevisionId } },
      url: `${DOCS_URL}/${encodeURIComponent(ref)}:batchUpdate` });
    const revisionId = result.writeControl?.requiredRevisionId;
    if (!revisionId) throw new ConnectorError("upstream_error", "Google Docs did not confirm the new revision.");
    return { revisionId };
  }

  async comment(ref: string, text: string, quoted?: string): Promise<{ commentId: string }> {
    checkId(ref);
    const content = text.trim().slice(0, MAX_COMMENT_CHARS);
    if (!content) throw new ConnectorError("invalid_request", "A comment needs text.");
    const body: Record<string, unknown> = { content };
    if (quoted?.trim()) body.quotedFileContent = { mimeType: "text/plain", value: quoted.trim().slice(0, 500) };
    const created = await this.api.json<{ id?: string }>({ method: "POST", idempotent: false, timeoutMs: TIMEOUT_MS, json: body,
      url: `${COMMENTS_URL}/${encodeURIComponent(ref)}/comments?fields=id` });
    if (!created.id) throw new ConnectorError("upstream_error", "Google Drive did not confirm the comment.");
    return { commentId: created.id };
  }

  async deleteComment(ref: string, commentId: string): Promise<void> {
    checkId(ref);
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(commentId)) throw new ConnectorError("invalid_request", "That is not a valid comment id.");
    await this.api.empty({ method: "DELETE", idempotent: true, timeoutMs: TIMEOUT_MS,
      url: `${COMMENTS_URL}/${encodeURIComponent(ref)}/comments/${encodeURIComponent(commentId)}` });
  }
}

function checkId(ref: string): void {
  if (!DRIVE_ID.test(ref)) throw new ConnectorError("invalid_request", "That is not a valid Google Doc id.");
}
