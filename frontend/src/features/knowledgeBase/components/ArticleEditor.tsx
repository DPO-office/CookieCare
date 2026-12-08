import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Check, ChevronDown, ExternalLink, Loader2, MessageSquareWarning, PanelRightOpen, Pencil, Plus, XCircle } from "lucide-react";
import { DEFAULT_APPROVE_NOTE, PROVISION_KINDS } from "../constants";
import { flagLabel, flagsOf, formatFlagMessage, isBlocking } from "../flags";
import { isApproved, isEdited, provisionTitle, type ReviewReference } from "../hooks/useReviewWorkspace";
import type { ProvisionChanges, RelationCreateInput, RelationFixChanges, ReviewDecision, ReviewFlag, ReviewProvision } from "../types";
import { formatRelative } from "../utils";
import { AddLinkForm, LinkActions } from "./LinkActions";
import { TextDiff } from "./TextDiff";

type Reference = ReviewReference;

/** Human-readable label and subtle pill style for every graph relationship type. */
const RELATION_LABELS: Record<string, string> = {
  explicit_reference: "explicit reference",
  explicit_relative_reference: "relative reference",
  range_reference: "range reference",
  external_reference: "external reference",
  refers_to: "refers to",
  defined_term: "defined term",
  defines: "defines",
  exempts_from: "exempts from",
  exception_to: "exception to",
  exception_to_exemption: "exception to exemption",
  conditional_exemption: "conditional exemption",
  notification_dependent_exemption: "notification exemption",
  depends_on: "depends on",
  penalty_for: "penalty for",
  alternative_to: "alternative to",
  interprets: "interprets",
};

function relationLabel(type: string): string {
  return RELATION_LABELS[type] ?? type.replace(/_/g, " ");
}

function relationStyle(type: string): string {
  if (type === "penalty_for") return "border-[#F5D0CE] bg-[#FEF2F2] text-[#B54A45]";
  if (type === "exempts_from" || type === "exception_to" || type === "exception_to_exemption" ||
      type === "conditional_exemption" || type === "notification_dependent_exemption")
    return "border-[#F3D2B3] bg-[#FFF8F1] text-[#B45309]";
  if (type === "defined_term" || type === "defines") return "border-[#BCE3DC] bg-[#F0FAF8] text-[#2B7A6F]";
  if (type === "depends_on" || type === "alternative_to" || type === "interprets")
    return "border-[rgba(79,91,217,0.2)] bg-[#F5F6FF] text-[#4F5BD9]";
  return "border-[rgba(16,24,40,0.1)] bg-white text-[#475467]";
}

const CONTAINER_KINDS = new Set(["chapter", "part", "title", "division", "schedule", "annex"]);
const SHOWN_CHECKS = 3;

/** Full readable target name for links: "Section 2(s)" instead of bare "(s)". */
function targetCitation(provision: ReviewProvision): string {
  const label = provision.citation?.label?.trim();
  if (label && !/^\([^)]+\)$/.test(label)) return label;
  const path = provision.citation?.path?.filter(Boolean) ?? [];
  if (path.length > 1) return path.slice(-2).join(" ");
  return label || provisionTitle(provision);
}

/** Clean one-line preview of a link target's text so reviewers can verify targets without clicking away. */
function targetSnippet(provision: ReviewProvision): string {
  if (CONTAINER_KINDS.has(provision.kind)) return "";
  return provision.text
    .replace(/\s+/gu, " ")
    .replace(/^(?:\d+[A-Z]*(?:\.\d+)*\.\s*)?(?:\(\s*[\w.]+\s*\)\s*)+/u, "")
    .replace(/^\d+[A-Z]*\.\s+/u, "")
    .trim();
}

interface ArticleEditorProps {
  provision: ReviewProvision;
  references: Reference[];
  byDraftId: Map<string, ReviewProvision>;
  locked: boolean;
  busy: boolean;
  actionError: string | null;
  documentOpen: boolean;
  onShowPage: (page: number) => void;
  onSelect: (id: string) => void;
  onDecide: (decision: ReviewDecision, reason: string) => Promise<boolean>;
  onSave: (changes: ProvisionChanges, reason: string) => Promise<boolean>;
  onDecideLink: (reference: Reference, decision: "approve" | "reject", reason: string) => Promise<boolean>;
  onFixLink: (reference: Reference, change: RelationFixChanges, reason: string) => Promise<boolean>;
  onAddLink: (input: RelationCreateInput) => Promise<boolean>;
}

function status(provision: ReviewProvision): { label: string; className: string } | null {
  const decision = provision.latest_review?.decision;
  if (decision === "approve") return { label: "Approved", className: "bg-badge-green text-badge-green-text" };
  if (decision === "reject") return { label: "Rejected", className: "bg-badge-red text-badge-red-text" };
  if (decision === "request_changes") return { label: "Changes requested", className: "bg-badge-yellow text-badge-yellow-text" };
  if (flagsOf(provision).some(isBlocking) || provision.reconstruction_status !== "complete")
    return { label: "Needs a look", className: "bg-badge-red text-badge-red-text" };
  if (flagsOf(provision).length) return { label: "Minor note", className: "bg-badge-yellow text-badge-yellow-text" };
  return null;
}

function Check_({ flag, provision, byDraftId }: { flag: ReviewFlag; provision: ReviewProvision; byDraftId: Map<string, ReviewProvision> }) {
  return (
    <li className="flex gap-2.5 py-2">
      <span className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${isBlocking(flag) ? "bg-[#D9534F]" : "bg-[#E4A951]"}`} />
      <div className="min-w-0 flex-1 text-[12.5px] leading-relaxed">
        <p className="font-medium text-[#1a1a1a]">{flagLabel(flag.code)}</p>
        <p className="break-words text-dark-200">{formatFlagMessage(flag.message, provision, byDraftId)}</p>
        {flag.evidence?.text && <p className="mt-0.5 truncate italic text-[#98A2B3]">“{flag.evidence.text}”</p>}
      </div>
    </li>
  );
}

export const ArticleEditor = memo(function ArticleEditor({ provision, references, byDraftId, locked, busy, actionError, documentOpen, onShowPage, onSelect,
  onDecide, onSave, onDecideLink, onFixLink, onAddLink }: ArticleEditorProps) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(provision.text);
  const [kind, setKind] = useState(provision.kind);
  const [label, setLabel] = useState(provision.original_label ?? "");
  const [showChanges, setShowChanges] = useState(false);
  const [allChecks, setAllChecks] = useState(false);
  const [linksOpen, setLinksOpen] = useState(true);
  const [addingLink, setAddingLink] = useState(false);
  const [draftMention, setDraftMention] = useState("");
  /** A decision that needs a note before it is sent. */
  const [composing, setComposing] = useState<ReviewDecision | "save" | null>(null);
  const [note, setNote] = useState("");
  const noteRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setEditing(false); setText(provision.text); setKind(provision.kind); setLabel(provision.original_label ?? "");
    setShowChanges(false); setAllChecks(false); setLinksOpen(true); setAddingLink(false); setDraftMention(""); setComposing(null); setNote("");
  }, [provision.id, provision.revision, provision.text, provision.kind, provision.original_label]);
  useEffect(() => { if (composing) noteRef.current?.focus(); }, [composing]);

  const changes = useMemo(() => {
    const next: ProvisionChanges = {};
    if (text !== provision.text) next.text = text;
    if (kind !== provision.kind) next.kind = kind;
    if ((label.trim() || null) !== (provision.original_label || null)) next.originalLabel = label.trim() || null;
    return next;
  }, [text, kind, label, provision]);
  const dirty = Object.keys(changes).length > 0;
  const flags = flagsOf(provision);
  const blocking = flags.filter(isBlocking);
  // Link problems are shown with their link; any whose link is not in the saved draft stay with the article.
  const checks = flags.filter(flag => !flag.relationshipId || !references.some(r => r.id === flag.relationshipId));
  const flaggedLinks = references.filter(r => r.linkState === "needs_decision" ||
    (r.linkState === "unstored" && (r.reviewFlags ?? []).length > 0)).length;
  const targetChoices = useMemo(() => [...byDraftId.values()].filter(item => item.id !== provision.id), [byDraftId, provision.id]);
  const crossReferences = useMemo(() => references.filter(r => r.displayType !== "defined_term"), [references]);
  const definedTerms = useMemo(() => references.filter(r => r.displayType === "defined_term"), [references]);
  const path = provision.citation?.path?.filter(Boolean) ?? [];
  const badge = status(provision);
  const kindOptions = PROVISION_KINDS.includes(provision.kind as never) ? PROVISION_KINDS : [provision.kind, ...PROVISION_KINDS];

  const approve = () => {
    // Approving over a serious problem is a decision about that problem: it needs a word on what was checked.
    if (blocking.length) { setComposing("approve"); return; }
    void onDecide("approve", DEFAULT_APPROVE_NOTE);
  };
  const submit = async () => {
    const reason = note.trim();
    if (!reason || !composing) return;
    if (composing === "save") { if (await onSave(changes, reason)) { setEditing(false); setComposing(null); } return; }
    const checked = composing === "approve" && blocking.length
      ? ` [Checked: ${[...new Set(blocking.map(flag => flagLabel(flag.code)))].join("; ")}]` : "";
    if (await onDecide(composing, reason + checked)) setComposing(null);
  };
  const prompt = composing === "approve" ? `What did you check? This article has ${blocking.length} serious problem${blocking.length === 1 ? "" : "s"}.`
    : composing === "reject" ? "Why should this article be rejected?"
      : composing === "request_changes" ? "What needs to change?" : "Why are you changing this article?";
  const confirm = composing === "approve" ? "Approve" : composing === "reject" ? "Reject" : composing === "request_changes" ? "Request changes" : "Save correction";

  return (
    <section className="flex h-full min-h-0 flex-col bg-white">
      <div className="min-h-0 flex-1 overflow-y-auto px-7 pb-8 pt-6">
        {/* Where it is, what it is, and its state, in one compact header. */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            {path.length > 1 && <p className="truncate text-[11.5px] text-[#98A2B3]">{path.slice(0, -1).join(" › ")}</p>}
            <div className="mt-0.5 flex flex-wrap items-center gap-2">
              <h2 className="text-[21px] font-semibold tracking-[-0.03em] text-[#1a1a1a]">{provisionTitle(provision)}</h2>
              {badge && <span className={`score-badge text-[11px] font-medium ${badge.className}`}>{badge.label}</span>}
              {provision.reopened && <span className="score-badge bg-badge-red text-[11px] font-medium text-badge-red-text"
                title="A later extraction found a problem that was not there when this was reviewed">Reopened</span>}
              {isEdited(provision) && <span className="score-badge bg-[#EEF2FF] text-[11px] font-medium text-[#4F5BD9]">Edited</span>}
            </div>
            {provision.latest_review && (
              <p className="mt-1 truncate text-[12px] text-dark-200">“{provision.latest_review.reason}” · {formatRelative(provision.latest_review.reviewedAt)}</p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {(provision.pages ?? []).slice(0, 2).map((page) => (
              <button key={page} type="button" onClick={() => onShowPage(page)}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[rgba(79,91,217,0.18)] bg-[#F5F6FF] px-3 py-1 text-[12px] font-medium text-[#4F5BD9] transition-colors hover:bg-[#EEF2FF]"
                title={documentOpen ? `Show page ${page} in the PDF` : `Open the PDF at page ${page}`}>
                {documentOpen ? <ExternalLink className="h-3.5 w-3.5" /> : <PanelRightOpen className="h-3.5 w-3.5" />} Page {page}
              </button>
            ))}
          </div>
        </div>

        {checks.length > 0 && (
          <div className={`mt-5 rounded-lg border px-3.5 py-2.5 ${blocking.length ? "border-[#F5D0CE] bg-[#FFFBFA]" : "border-[#F3E2C2] bg-[#FFFDF8]"}`}>
            <p className="pb-0.5 text-[12px] font-semibold text-[#1a1a1a]">Things to check</p>
            <ul className="divide-y divide-[rgba(16,24,40,0.05)]">
              {(allChecks ? checks : checks.slice(0, SHOWN_CHECKS)).map((flag, index) => (
                <Check_ key={index} flag={flag} provision={provision} byDraftId={byDraftId} />
              ))}
            </ul>
            {checks.length > SHOWN_CHECKS && (
              <button type="button" className="pt-1 text-[12px] font-medium text-[#4F5BD9]" onClick={() => setAllChecks(value => !value)}>
                {allChecks ? "Show fewer" : `Show ${checks.length - SHOWN_CHECKS} more`}
              </button>
            )}
          </div>
        )}

        {/* The text: read first, edited only on purpose. */}
        <div className="mt-6">
          {editing ? (
            <div className="space-y-3">
              <div className="grid grid-cols-[1fr_160px] gap-2">
                <input className="vlt-input" value={label} placeholder="Label, e.g. Section 5" aria-label="Label" onChange={(event) => setLabel(event.target.value)} />
                <select className="vlt-input" value={kind} aria-label="Kind" onChange={(event) => setKind(event.target.value)}>
                  {kindOptions.map((option) => <option key={option} value={option}>{option.replace(/_/g, " ")}</option>)}
                </select>
              </div>
              <textarea className="vlt-input min-h-[260px] resize-y text-[14px] leading-[1.7]" value={text} aria-label="Article text"
                onChange={(event) => setText(event.target.value)} />
              <p className="text-[11.5px] text-[#98A2B3]">Saving creates a new revision, which then needs approval.</p>
            </div>
          ) : showChanges ? (
            <div className="rounded-lg bg-[#F7F8FB] px-4 py-3.5 text-[14px] leading-[1.75]"><TextDiff before={provision.original_text} after={provision.text} /></div>
          ) : (
            <p className="whitespace-pre-wrap text-[14.5px] leading-[1.8] text-[#1f2937]">{provision.text}</p>
          )}
          {!locked && !editing && (
            <div className="mt-3 flex items-center gap-3">
              <button type="button" className="inline-flex items-center gap-1.5 text-[12px] font-medium text-dark-200 hover:text-[#4F5BD9]" onClick={() => setEditing(true)}>
                <Pencil className="h-3 w-3" /> Edit text or label
              </button>
              {isEdited(provision) && (
                <button type="button" className="text-[12px] font-medium text-dark-200 hover:text-[#4F5BD9]" onClick={() => setShowChanges(value => !value)}>
                  {showChanges ? "Hide changes" : "Show changes from extraction"}
                </button>
              )}
            </div>
          )}
        </div>

        {(!locked || references.length > 0) && (
          <div className="mt-7 border-t border-[rgba(16,24,40,0.06)] pt-4">
            <div className="flex items-center justify-between gap-2">
              <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => setLinksOpen(value => !value)} aria-expanded={linksOpen}>
                <ChevronDown className={`h-3.5 w-3.5 text-[#98A2B3] transition-transform ${linksOpen ? "" : "-rotate-90"}`} />
                <span className="text-[12.5px] font-semibold text-[#1a1a1a]">Links to other provisions</span>
                <span className="rounded-md bg-[#F2F4F7] px-1.5 py-px text-[11px] font-medium tabular-nums text-[#667085]">{references.length}</span>
                {flaggedLinks > 0 && <span className="rounded-md bg-[#FEF2F2] px-1.5 py-px text-[11px] font-medium text-[#B54A45]">{flaggedLinks} to check</span>}
              </button>
              {!locked && !addingLink && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const selected = window.getSelection?.()?.toString().trim() ?? "";
                    setDraftMention(selected.length > 0 && selected.length <= 200 ? selected : "");
                    setLinksOpen(true);
                    setAddingLink(true);
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[rgba(79,91,217,0.22)] bg-[#F5F6FF] px-2 py-1 text-[11.5px] font-medium text-[#4F5BD9] transition-colors hover:bg-[#EEF2FF]"
                  title="Add a relation that extraction missed (tip: highlight text in the article first to pre-fill)"
                >
                  <Plus className="h-3 w-3" /> Add link
                </button>
              )}
            </div>
            {linksOpen && (
              <div className="mt-3 space-y-3.5">
                {!locked && addingLink && (
                  <AddLinkForm
                    sourceProvisionId={provision.id}
                    initialMention={draftMention}
                    candidates={targetChoices}
                    busy={busy}
                    label={targetCitation}
                    snippet={targetSnippet}
                    kindLabel={relationLabel}
                    onAdd={onAddLink}
                    onCancel={() => { setAddingLink(false); setDraftMention(""); }}
                  />
                )}
                {references.length === 0 && !addingLink && (
                  <p className="text-[12px] text-[#98A2B3]">No links detected for this article.</p>
                )}
                {[
                  { key: "refs", heading: definedTerms.length > 0 ? "References" : null, items: crossReferences },
                  { key: "defs", heading: "Defined terms", items: definedTerms },
                ].filter(group => group.items.length > 0).map(group => (
                  <div key={group.key}>
                    {group.heading && (
                      <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[#98A2B3]">
                        {group.heading} · {group.items.length}
                      </p>
                    )}
                    <ul className="divide-y divide-[rgba(16,24,40,0.06)] overflow-visible rounded-lg border border-[rgba(16,24,40,0.08)] bg-[#FCFCFD]">
                      {group.items.map((reference, index) => {
                        const effect = reference.semanticEffect;
                        const linkFlags = reference.reviewFlags ?? [];
                        const preview = reference.targets.length === 1 ? targetSnippet(reference.targets[0]!) : "";
                        return (
                          <li key={reference.id ?? index} className={`px-3 py-2.5 text-[12.5px] transition-colors hover:bg-white ${
                            reference.linkState === "dismissed" ? "opacity-60" : ""}`}>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                              <span className="font-medium text-[#1a1a1a]">“{reference.exactMention}”</span>
                              <span className="inline-flex shrink-0 items-center gap-1" title={`Relation type: ${reference.displayType}`}>
                                <span className="h-px w-2.5 bg-[#D0D5DD]" />
                                <span className={`rounded-md border px-1.5 py-px text-[10.5px] font-medium ${relationStyle(reference.displayType)}`}>
                                  {relationLabel(reference.displayType)}
                                </span>
                                <ArrowRight className="h-3 w-3 text-[#98A2B3]" />
                              </span>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {reference.targets.length ? reference.targets.map((target) => (
                                  <button key={target.id} type="button"
                                    className="inline-flex items-center rounded-md border border-[rgba(79,91,217,0.2)] bg-[#F5F6FF] px-2 py-0.5 text-[11.5px] font-medium text-[#4F5BD9] transition-colors hover:border-[rgba(79,91,217,0.38)] hover:bg-[#EEF2FF]"
                                    onClick={() => onSelect(target.id)}>
                                    {targetCitation(target)}
                                  </button>
                                )) : (
                                  <span className="inline-flex items-center rounded-md border border-[rgba(16,24,40,0.08)] bg-[#F4F5F8] px-2 py-0.5 text-[11.5px] text-[#667085]">
                                    {reference.status === "external_unavailable"
                                      ? `External · ${[reference.externalTarget?.instrumentHint ?? reference.targetHint ?? "other law", reference.externalTarget?.provisionHint].filter(Boolean).join(" · ")}`
                                      : "No target found"}
                                  </span>
                                )}
                                {reference.isManual && (
                                  <span className="rounded bg-[#EEF2FF] px-1.5 py-px text-[10px] font-medium text-[#4F5BD9]">Manual</span>
                                )}
                                {!reference.isManual && reference.isCorrected && (
                                  <span className="rounded bg-[#EEF2FF] px-1.5 py-px text-[10px] font-medium text-[#4F5BD9]">Edited</span>
                                )}
                              </div>
                            </div>
                            {preview && (
                              <p className="mt-1 truncate text-[11.5px] text-[#667085]">{preview}</p>
                            )}
                            {(effect?.limitedRule || effect?.limitedFor || reference.semanticCondition) && (
                              <p className="mt-1 text-[11.5px] text-dark-200">
                                {effect?.limitedRule && <>Limits “{effect.limitedRule}”{reference.limitedRules.length ? ` (${reference.limitedRules.map(targetCitation).join(", ")})` : ""}. </>}
                                {effect?.limitedFor && <>For “{effect.limitedFor}”. </>}
                                {reference.semanticCondition && <>When “{reference.semanticCondition}”.</>}
                              </p>
                            )}
                            {linkFlags.length > 0 && (
                              <p className="mt-1 flex items-center gap-1.5 text-[11.5px] text-[#B54A45]"
                                title={linkFlags.map(flag => formatFlagMessage(flag.message, provision, byDraftId)).join("\n")}>
                                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#D9534F]" />
                                <span className="truncate">{[...new Set(linkFlags.map(flag => flagLabel(flag.code)))].join(" · ")}</span>
                              </p>
                            )}
                            {!locked && (
                              <LinkActions key={`${reference.id}:${reference.edges.map(edge => `${edge.revision}:${edge.latest_review?.decision ?? ""}`).join(",")}`}
                                sourceProvisionId={provision.id}
                                reference={reference} candidates={targetChoices} busy={busy} label={targetCitation}
                                snippet={targetSnippet} kindLabel={relationLabel}
                                onDecide={(decision, reason) => onDecideLink(reference, decision, reason)}
                                onFix={(change, reason) => onFixLink(reference, change, reason)}
                                onCreate={onAddLink} />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {!locked && (
        <div className="border-t border-[rgba(16,24,40,0.06)] bg-white px-7 py-3.5">
          {composing && (
            <div className="mb-3">
              <p className="mb-1.5 text-[12px] font-medium text-[#344054]">{prompt}</p>
              <textarea ref={noteRef} className="vlt-input min-h-[64px] resize-none text-[13px]" value={note}
                onChange={(event) => setNote(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void submit(); }} />
            </div>
          )}
          {actionError && <p className="mb-2 text-[12px] text-[#B54A45]">{actionError}</p>}
          <div className="flex flex-wrap items-center gap-2">
            {composing ? (
              <>
                <button type="button" className="vlt-btn-primary" disabled={busy || !note.trim()} onClick={() => void submit()}>
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{confirm}
                </button>
                <button type="button" className="vlt-btn-ghost" disabled={busy} onClick={() => setComposing(null)}>Cancel</button>
              </>
            ) : editing ? (
              <>
                <button type="button" className="vlt-btn-primary" disabled={busy || !dirty} onClick={() => setComposing("save")}>Save correction</button>
                <button type="button" className="vlt-btn-ghost" disabled={busy} onClick={() => {
                  setEditing(false); setText(provision.text); setKind(provision.kind); setLabel(provision.original_label ?? "");
                }}>Cancel</button>
              </>
            ) : (
              <>
                <button type="button" className="vlt-btn-primary" disabled={busy || isApproved(provision)} onClick={approve}
                  title={blocking.length ? "Approve after noting what you checked" : "Approve (A)"}>
                  {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  {isApproved(provision) ? "Approved" : "Approve"}
                </button>
                <button type="button" className="vlt-btn-ghost" disabled={busy} onClick={() => setComposing("request_changes")}>
                  <MessageSquareWarning className="h-3.5 w-3.5" /> Request changes
                </button>
                <button type="button" className="vlt-btn-ghost" disabled={busy} onClick={() => setComposing("reject")}>
                  <XCircle className="h-3.5 w-3.5" /> Reject
                </button>
                <span className="ml-auto hidden text-[11px] text-[#98A2B3] xl:inline">J / K to move · A to approve</span>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
});
