/**
 * The connector layer's public vocabulary. Modules (Analysis, Drafting, Negotiate, …) depend on these types only;
 * they never see tokens, HTTP details or which protocol a connector speaks.
 */

/**
 * Connectors the platform knows about: built-in providers by name, and remote MCP servers an administrator added
 * ("mcp-<slug>").
 */
export type ConnectorId = "google-drive" | `mcp-${string}`;

/**
 * Who a connection belongs to. V1 connections are personal; the schema already carries `type` so organisation-wide
 * connections (an admin-installed document management system, for example) can be added without a migration.
 */
export interface OwnerRef {
  type: "user";
  id: string;
}

export const userOwner = (userId: string): OwnerRef => ({ type: "user", id: userId });

export type ConnectionStatus = "active" | "reauth_required" | "revoked";

/** A connection as modules and the UI see it. Secrets live elsewhere and are never part of this shape. */
export interface Connection {
  id: string;
  connectorId: ConnectorId;
  owner: OwnerRef;
  /** The account's stable id at the provider (Google's `sub`). */
  externalAccountId: string;
  /** What the user recognises the account by, e.g. an email address. */
  accountLabel: string | null;
  status: ConnectionStatus;
  grantedScopes: string[];
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
  /** The last user-safe failure reason, cleared when the connection works again. */
  lastError: string | null;
}

/** OAuth tokens for one connection. Only the token service and provider adapters handle this shape. */
export interface TokenSet {
  accessToken: string;
  /** Null when the provider did not issue one; the stored refresh token is then kept. */
  refreshToken: string | null;
  /** Epoch milliseconds. */
  expiresAt: number;
  scopes: string[];
  tokenType: string;
}

/** What a provider says about a file before any content is downloaded. */
export interface RemoteFileMeta {
  /** The provider's file id. */
  ref: string;
  name: string;
  mimeType: string;
  sizeBytes: number | null;
  modifiedAt: string | null;
  /** The provider's version marker for this exact content (Drive's `version`). */
  revision: string | null;
  webUrl: string | null;
}

/** A downloaded (or exported) file with everything needed to prove later exactly what was read. */
export interface FetchedFile {
  meta: RemoteFileMeta;
  bytes: Buffer;
  /** The type of `bytes`. Differs from meta.mimeType when a native format was exported (Google Doc → .docx). */
  mimeType: string;
  /** A file name with an extension matching `mimeType`. */
  fileName: string;
  sha256: string;
  /** Set when `bytes` were produced by an export from a provider-native format. */
  exportedFrom: string | null;
  fetchedAt: string;
}

export interface FetchOptions {
  /** Refuse (file_too_large) instead of reading more than this. Defaults to the provider's own limit. */
  maxBytes?: number;
  /**
   * Types the caller can use, checked against the type that would be delivered (after any export) BEFORE downloading;
   * anything else fails with file_unsupported.
   */
  acceptMimeTypes?: readonly string[];
  /** Metadata from a getMeta call just made for the same file, to skip a second lookup. */
  knownMeta?: RemoteFileMeta;
  signal?: AbortSignal;
}

/** Read access to files in a connected account. */
export interface DocumentSource {
  /** Metadata of the file; shortcuts/aliases are followed, so `ref` in the result may differ from the input. */
  getMeta(ref: string, options?: { signal?: AbortSignal }): Promise<RemoteFileMeta>;
  fetch(ref: string, options?: FetchOptions): Promise<FetchedFile>;
  /**
   * Files whose name contains every word of `query`, newest first. Only files this app may read are returned (for
   * Google Drive with drive.file: files the user picked before or the app created).
   */
  search(query: string, options?: { limit?: number; signal?: AbortSignal }): Promise<RemoteFileMeta[]>;
}

export interface UploadFileInput {
  name: string;
  /** Content type of `bytes` (e.g. DOCX, HTML, Markdown). */
  mimeType: string;
  bytes: Buffer;
  /** When true, convert into the provider's native editable document format (e.g. Google Doc). */
  convertToNative?: boolean;
  /** Optional destination folder id in the provider. */
  folderId?: string | null;
  signal?: AbortSignal;
}

/** Write access to create files in a connected account (e.g. saving a report or redlined .docx as a Google Doc). */
export interface DocumentSink {
  upload(input: UploadFileInput): Promise<RemoteFileMeta>;
}

/** A file's current state, as an edit must check it right before writing. */
export interface EditableFileState {
  meta: RemoteFileMeta;
  /** The id of the current content revision (binary files), or null for provider-native documents. */
  headRevisionId: string | null;
  /** The user may change the file's content. */
  canEdit: boolean;
  /** The user may share the file (needed to let the platform's own editor identity in). */
  canShare: boolean;
}

/**
 * Changes existing files in a connected account with the user's own access. Every write names the revision it was
 * computed from and is refused when the file moved on, so a write never silently overwrites someone else's change.
 */
export interface DocumentEditor {
  current(ref: string, options?: { signal?: AbortSignal }): Promise<EditableFileState>;
  /** Downloads the current content (binary files only), as read for an edit. */
  download(ref: string, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<Buffer>;
  /** Replaces the content with `bytes` as a new revision, refused unless the head revision is still `expectedHeadRevisionId`. */
  replaceContent(ref: string, input: { bytes: Buffer; mimeType: string; expectedHeadRevisionId: string; signal?: AbortSignal }):
    Promise<EditableFileState>;
  /** Keeps a revision forever, so an earlier version can always be restored (binary files). */
  keepRevision(ref: string, revisionId: string): Promise<void>;
  readRevision(ref: string, revisionId: string, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<Buffer>;
  /** Gives another account write access; `created` is false when it already had access (then never remove it). */
  grantWriter(ref: string, email: string): Promise<{ permissionId: string; created: boolean }>;
  removePermission(ref: string, permissionId: string): Promise<void>;
}

/** A provider-native document's visible text and where each character sits in the provider's own index space. */
export interface NativeDocText {
  /** Opaque revision id: a write must name it and is refused if the document changed since. */
  revisionId: string;
  /** Paragraph text joined by "\n" (each paragraph's own end-of-paragraph mark). */
  text: string;
  /** indexOf[i] = the provider index of text[i]. */
  indexOf: number[];
  title: string;
}

export type NativeTextEdit =
  | { kind: "delete"; startIndex: number; endIndex: number }
  | { kind: "insert"; index: number; text: string };

/**
 * Edits provider-native documents (Google Docs) as the platform's own named identity ("LORA"), so the provider's
 * version history and comments show who made each change. It can only reach a document the user shared with it.
 */
export interface AgentDocumentEditor {
  /** The identity's account email (what the user's access is shared with). */
  readonly identityEmail: string;
  read(ref: string, options?: { signal?: AbortSignal }): Promise<NativeDocText>;
  /** Applies edits in the order given, atomically, only if the document is still at `requiredRevisionId`. */
  apply(ref: string, edits: NativeTextEdit[], requiredRevisionId: string): Promise<{ revisionId: string }>;
  comment(ref: string, text: string, quoted?: string): Promise<{ commentId: string }>;
  deleteComment(ref: string, commentId: string): Promise<void>;
}

/** A tool a connected app offers (an MCP tool). Descriptions come from the app's provider: untrusted text. */
export interface ToolInfo {
  name: string;
  title: string | null;
  description: string;
  inputSchema: Record<string, unknown>;
  /** The provider says the tool only reads (MCP readOnlyHint). A hint, not a guarantee. */
  readOnly: boolean;
  /** The provider says the tool may delete or overwrite (MCP destructiveHint). */
  destructive: boolean;
}

/** A tool call's result as text, size-capped. */
export interface ToolResult {
  text: string;
  isError: boolean;
  truncated: boolean;
}

/** Tools of one connected app, already filtered by the administrator's tool policy. */
export interface ToolSource {
  list(options?: { signal?: AbortSignal }): Promise<ToolInfo[]>;
  call(name: string, args: Record<string, unknown>, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<ToolResult>;
}

/** Who is acting and for which product surface; recorded in the audit log with every call. */
export interface ActorContext {
  userId: string;
  /** The module making the call, e.g. "analysis". */
  module: string;
  /** Optional correlation id (analysis session, drafting session, request id). */
  correlationId?: string | null;
}
