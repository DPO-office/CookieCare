import { z } from "zod";
import { IdSchema, ModelQuoteSchema } from "./common.js";

export interface Block {
  id: string;
  start: number;
  end: number;
  page: number | null;
  /** furniture = a running page header or footer: kept for offsets, never shown to models or quoted across. */
  kind: "heading" | "text" | "list_item" | "furniture";
  sectionId: string;
  /** Sub-reference of a lettered or numbered item inside a section, e.g. "9.2(a)". */
  ref: string | null;
}

export interface Section {
  id: string;
  /** Numbering as printed: "9.2", "Annex 2", "IV". Null for unnumbered headings and the preamble. */
  ref: string | null;
  heading: string;
  level: number;
  start: number;
  end: number;
  parentId: string | null;
  blockIds: string[];
}

export interface Definition { term: string; sectionId: string; start: number; end: number; text: string }

export interface DocumentReference {
  fromSectionId: string;
  mention: string;
  start: number;
  end: number;
  /** Resolved section in the same document, if the mention points inside it. */
  targetSectionId: string | null;
  external: boolean;
}

/** A link in the document: a PDF link annotation (may have no printed URL) or a URL written in the text. */
export interface DocumentLink {
  url: string;
  pages: number[];
  /** Words under or around the link, for showing which clause points to it. */
  anchorText: string;
  source: "annotation" | "text" | "both";
}

/** Where a document came from when it was fetched from a link rather than uploaded. A snapshot: never re-fetched. */
export interface FetchedSource {
  url: string;
  finalUrl: string;
  fetchedAt: string;
  sha256: string;
  contentType: string;
  /** The uploaded document whose link was followed. */
  linkedFrom: string;
}

export type ReadingMode = "full" | "windowed";

export interface DocumentWindow { index: number; sectionIds: string[]; start: number; end: number }

export const DocumentProfileSchema = z.strictObject({
  documentType: z.string().describe("One of the document types offered, or 'other: <short name>'"),
  title: z.string().nullable(),
  summary: z.string().describe("Two sentences: what the document is for"),
  parties: z.array(z.strictObject({
    name: z.string(),
    roles: z.array(z.string()).describe("Legal roles the document gives this party, using the role words offered where they fit"),
    quote: ModelQuoteSchema.nullable(),
  })),
  governingLaw: z.string().nullable(),
  governingLawQuote: ModelQuoteSchema.nullable().optional(),
  jurisdiction: z.string().nullable().optional().describe("Country or jurisdiction explicitly named in the governing-law clause"),
  flows: z.array(z.strictObject({ description: z.string(), quote: ModelQuoteSchema })).max(8).optional(),
  termAndExit: z.array(z.strictObject({ description: z.string(), quote: ModelQuoteSchema })).max(8).optional(),
  regimeSignals: z.array(z.strictObject({
    regimeId: z.string().describe("A regime id from the list offered, or 'unknown: <name>' for a law not in the list"),
    quote: ModelQuoteSchema,
  })).describe("Explicit signs of which laws, regulations, standards or frameworks the document is written for or refers to"),
  activities: z.array(z.strictObject({ activity: z.string(), quote: ModelQuoteSchema }))
    .describe("What the document says the parties do or must do: payments, sub-contracting, handling of information, " +
      "work abroad, termination, notices..."),
  externalReferences: z.array(z.strictObject({ mention: z.string(), quote: ModelQuoteSchema }))
    .describe("Other documents or URLs whose terms the document relies on"),
  language: z.string(),
  isPlaybook: z.boolean().describe("True when the document is a company playbook or policy of positions, not a contract"),
});
export type DocumentProfile = z.infer<typeof DocumentProfileSchema>;

export interface AnalysisDocument {
  /** A playbook's positions as read once by the playbook reader (quotes checked when turned into cards). */
  playbook?: import("./playbook.js").PlaybookExtraction | null;
  id: string;
  sessionId: string;
  name: string;
  sourceMimeType?: string | null;
  /** 1 = first upload in the session. */
  order: number;
  uploadedAt: string;
  text: string;
  pageBreaks: number[];
  blocks: Block[];
  sections: Section[];
  definitions: Definition[];
  references: DocumentReference[];
  tokenEstimate: number;
  readingMode: ReadingMode;
  windows: DocumentWindow[];
  profile: DocumentProfile | null;
  /** A document derived for a what-if check carries its origin. */
  derivedFrom: { docId: string; sectionRef: string } | null;
  warnings: string[];
  /** Absent on documents stored before links were extracted; read with `doc.links ?? []`. */
  links?: DocumentLink[];
  /** Set when this document is a snapshot of a linked page, not an upload. */
  fetched?: FetchedSource | null;
  /** Word files: the other side's tracked insertions, deletions and comments (the text reads with them applied). */
  trackedChanges?: import("../utils/tracked-changes.js").TrackedChange[];
  /** Where the user can open the original (e.g. the Google Drive link of an imported file), for clickable citations. */
  sourceUrl?: string | null;
}

export const DocumentIdSchema = IdSchema;
