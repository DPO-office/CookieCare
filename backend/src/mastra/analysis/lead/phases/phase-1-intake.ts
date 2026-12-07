import { newId } from "../../schemas/common.js";
import type { AnalysisDocument } from "../../schemas/document.js";
import type { PastedDocMeta, TraceStep } from "../../schemas/trace.js";
import { joinShort, makeTraceStep } from "../../schemas/trace.js";
import type { AnalysisStore } from "../../storage.js";
import type { LeadContext } from "../../tools/lead-tools.js";
import type { ModelCall } from "../../utils/assess.js";
import { buildDocument } from "../../utils/build-document.js";
import { compactSessionIfNeeded } from "../../utils/compaction.js";
import { buildHistoryWindow, extractGiantPaste } from "../../utils/history-window.js";
import { ensureProfiles } from "../../utils/profile.js";

/** Block references ("(b72: …)", "[b12]") are internal and never reach the reader's trace. */
export function withoutBlockRefs(text: string): string {
  return text.replace(/\s*[([]\s*b\d+\b[^)\]]*[)\]]/g, "").replace(/\s{2,}/g, " ").trim();
}

/** Automatically extracts and indexes large pasted blocks (>3,000 chars) while leaving original message intact for the UI. */
export async function saveGiantPasteIfNeeded(
  store: AnalysisStore,
  sessionId: string,
  message: string,
  documents: AnalysisDocument[],
  emitTrace: (step: TraceStep) => void,
): Promise<{ leadUserMessage: string; userMessageForBrief: string; pastedDoc: PastedDocMeta | null }> {
  const pasted = extractGiantPaste(message);
  if (!pasted) return { leadUserMessage: message, userMessageForBrief: message, pastedDoc: null };
  const pastedDoc = buildDocument({
    id: newId("doc"),
    sessionId,
    name: `${pasted.title} (${documents.length + 1})`,
    order: (documents.at(-1)?.order ?? documents.length) + 1,
    text: pasted.pastedText,
  });
  await store.saveDocument(pastedDoc);
  documents.push(pastedDoc);
  emitTrace(makeTraceStep("docs-paste", `Prepared ${pastedDoc.name}`, "done", {
    stage: "documents", detail: "Indexed pasted text as a reviewable document",
  }));
  const pastedMeta: PastedDocMeta = {
    docId: pastedDoc.id,
    name: pastedDoc.name,
    instruction: pasted.instruction,
    chars: pasted.pastedText.length,
  };
  const leadUserMessage = `${pasted.instruction}\n\n[Long pasted text (${pasted.pastedText.length} chars) was automatically saved as document ${pastedDoc.id} (${pastedDoc.name}). Read or check it using document tools.]`;
  return { leadUserMessage, userMessageForBrief: pasted.instruction, pastedDoc: pastedMeta };
}

/** Phase 1a: Profile newly uploaded documents so the lead agent knows their type, parties, governing law, and playbook role. */
export async function profileSessionDocuments(
  ctx: LeadContext,
  profilerCall: ModelCall,
  emitTrace: (step: TraceStep) => void,
): Promise<{ calls: number }> {
  const unprofiled = ctx.documents.filter(d => !d.profile && !d.derivedFrom && !d.fetched);
  if (unprofiled.length) {
    emitTrace(makeTraceStep(
      "docs-profile",
      unprofiled.length === 1 ? `Understanding ${unprofiled[0]!.name}` : `Understanding ${unprofiled.length} documents`,
      "running",
      { stage: "documents", detail: "Identifying document type, parties, and governing law" },
    ));
  }
  const profiled = await ensureProfiles(ctx, profilerCall);
  if (unprofiled.length) {
    const detail = unprofiled.length === 1
      ? [
          unprofiled[0]!.profile?.documentType,
          unprofiled[0]!.profile?.governingLaw ? `governed by ${unprofiled[0]!.profile.governingLaw}` : null,
          unprofiled[0]!.profile?.parties?.length
            ? `${unprofiled[0]!.profile.parties.length} ${unprofiled[0]!.profile.parties.length === 1 ? "party" : "parties"}`
            : null,
        ].filter(Boolean).join(" · ")
      : joinShort(unprofiled.map(d => `${d.name}${d.profile?.documentType ? ` (${d.profile.documentType})` : ""}`), 3);
    emitTrace(makeTraceStep(
      "docs-profile",
      unprofiled.length === 1 ? `Identified ${unprofiled[0]!.name}` : `Identified ${unprofiled.length} documents`,
      "done",
      { stage: "documents", ...(detail ? { detail: withoutBlockRefs(detail) } : {}) },
    ));
  }
  return profiled;
}

export interface DetectedDocumentRoles {
  subjectDocs: AnalysisDocument[];
  detectedPlaybooks: AnalysisDocument[];
  activePlaybookId: string | null;
  autoRoleNotes: string[];
}

/** Phase 1b: Auto-detect uploaded playbooks vs. subject contracts from document profiles so users never have to label them manually. */
export function detectDocumentRoles(ctx: LeadContext): DetectedDocumentRoles {
  const userUploadedDocs = ctx.documents.filter(d =>
    !d.fetched && !d.derivedFrom && !/^(?:skillrules-|standard-|standardgen-)/.test(d.id));
  const isDetectedPlaybook = (d: AnalysisDocument) => Boolean(
    d.profile?.isPlaybook ||
    /\b(playbook|fallback\s*(?:matrix|guide)|redlin(?:e|ing)\s*(?:guide|policy|standard)|negotiation\s*(?:guide|policy|standard))\b/i.test(d.profile?.documentType ?? "") ||
    (!d.profile && /\bplaybook\b/i.test(d.name)),
  );
  const detectedPlaybooks = userUploadedDocs.filter(isDetectedPlaybook);
  const explicitPlaybookId = ctx.settings?.playbookDocId && userUploadedDocs.some(d => d.id === ctx.settings?.playbookDocId)
    ? ctx.settings.playbookDocId : null;
  const subjectDocs = userUploadedDocs.filter(d =>
    d.id !== explicitPlaybookId && !detectedPlaybooks.some(pb => pb.id === d.id));
  const autoPlaybook = !explicitPlaybookId && detectedPlaybooks.length === 1 && subjectDocs.length > 0
    ? detectedPlaybooks[0]! : null;
  if (autoPlaybook) {
    ctx.settings = { ...(ctx.settings ?? {}), playbookDocId: autoPlaybook.id };
  }
  const activePlaybookId = explicitPlaybookId ?? autoPlaybook?.id ?? (detectedPlaybooks.length === 1 ? detectedPlaybooks[0]!.id : null);
  const autoRoleNotes: string[] = [];
  if (autoPlaybook) {
    autoRoleNotes.push(
      `Document roles identified automatically from content: ${autoPlaybook.id} (${autoPlaybook.name}) is a company playbook ` +
      `(pass it as playbookDocId / rule source; do NOT check it as an agreement under review). ` +
      `Contract(s) under review: ${subjectDocs.map(d => `${d.id} (${d.name}${d.profile?.documentType ? `, ${d.profile.documentType}` : ""})`).join("; ")}.`,
    );
  } else if (detectedPlaybooks.length > 1 && !explicitPlaybookId) {
    autoRoleNotes.push(
      `Multiple documents look like playbooks (${detectedPlaybooks.map(d => `${d.id}: ${d.name}`).join("; ")}). ` +
      "Treat them as playbooks/reference standards rather than contracts under review unless the user says otherwise.",
    );
  }
  return { subjectDocs, detectedPlaybooks, activePlaybookId, autoRoleNotes };
}

/** Phase 1c: Loads persisted session memory + history window and triggers sync safety compaction if uncompacted backlog spikes. */
export async function prepareHistoryWindow(
  input: {
    store: AnalysisStore;
    historyLimit?: number;
    abortSignal?: AbortSignal;
    sessionId: string;
    leadUserMessage: string;
    compactorCall: ModelCall;
    emitTrace: (step: TraceStep) => void;
    keepTail: number;
    syncTriggerTokens: number;
    onUsage: (u: { inputTokens: number; outputTokens: number; cachedInputTokens?: number }) => void;
  },
) {
  let memory = await input.store.getSessionMemory(input.sessionId);
  const history = await input.store.listMessages(input.sessionId, input.historyLimit ?? 200);
  const maxHistoryTokens = Math.max(input.syncTriggerTokens, 2_000);
  let window = buildHistoryWindow({
    messages: history, memory, currentUserMessage: input.leadUserMessage, maxHistoryTokens, verbatimTail: input.keepTail,
  });
  if (window.uncompactedTokens >= input.syncTriggerTokens && window.uncompacted.length > input.keepTail && !input.abortSignal?.aborted) {
    input.emitTrace(makeTraceStep("lead-compact", "Condensing earlier conversation context", "running", { stage: "lead" }));
    const synced = await compactSessionIfNeeded({
      store: input.store, call: input.compactorCall, sessionId: input.sessionId, force: true, keepTail: input.keepTail,
      ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}), onUsage: input.onUsage,
    });
    if (synced.compacted && synced.memory) {
      memory = synced.memory;
      window = buildHistoryWindow({
        messages: history, memory, currentUserMessage: input.leadUserMessage, maxHistoryTokens, verbatimTail: input.keepTail,
      });
    }
    input.emitTrace(makeTraceStep("lead-compact", "Condensed earlier conversation context", synced.compacted ? "done" : "warn", { stage: "lead" }));
  }
  return { memory, history, window };
}
