import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Globe, Loader2, Pencil, Plus, RotateCcw, Search, Wrench, X } from "lucide-react";
import type { ReviewReference } from "../hooks/useReviewWorkspace";
import type {
  ExternalTargetHint, LinkDecisionReason, RelationCreateInput, RelationFixChanges, ReviewProvision,
} from "../types";

/** Kinds a reviewer can set; mirrors the stored edge vocabulary. */
export const LINK_KINDS = ["refers_to", "defined_term", "defines", "exempts_from", "exception_to",
  "exception_to_exemption", "conditional_exemption", "notification_dependent_exemption", "penalty_for",
  "depends_on", "alternative_to", "interprets", "external_reference"] as const;

const CONDITIONAL_KINDS = new Set([
  "exempts_from", "exception_to", "exception_to_exemption", "conditional_exemption",
  "notification_dependent_exemption", "depends_on",
]);

const REASONS: Record<LinkDecisionReason, string> = {
  flagged: "A check raised a problem with this link",
  legal_effect: "Changes what a rule means: needs your check",
  corrected: "You changed this link: confirm it",
  source_edited: "The article text was edited: confirm the link still holds",
};

const FIELD_CLASS =
  "w-full rounded-lg border border-[rgba(16,24,40,0.12)] bg-white px-2.5 py-1.5 text-[12.5px] leading-snug text-[#1a1a1a] outline-none transition-colors placeholder:text-[#98A2B3] focus:border-[#4F5BD9] focus:ring-2 focus:ring-[#4F5BD9]/15 disabled:cursor-not-allowed disabled:opacity-50";

const MAX_RESULTS = 50;

function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every(id => setA.has(id));
}

interface TargetProvisionPickerProps {
  /** Selected internal target provision IDs. Empty array means "Outside this document (external law)". */
  values: string[];
  candidates: ReviewProvision[];
  label: (provision: ReviewProvision) => string;
  snippet: (provision: ReviewProvision) => string;
  onChange: (next: string[]) => void;
  disabled?: boolean;
}

/**
 * Multi-select searchable target picker: lets reviewers attach one or many articles (e.g. "Articles 13 and 14")
 * or mark the citation as outside this document. Clicking rows toggles selection without closing the list.
 */
export function TargetProvisionPicker({
  values, candidates, label, snippet, onChange, disabled,
}: TargetProvisionPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [menuStyle, setMenuStyle] = useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const reposition = useCallback(() => {
    const trigger = containerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const width = Math.min(Math.max(rect.width, 300), window.innerWidth - margin * 2);
    const left = Math.min(Math.max(margin, rect.left), window.innerWidth - width - margin);
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openAbove = spaceBelow < 260 && spaceAbove > spaceBelow;
    if (openAbove) {
      setMenuStyle({
        bottom: window.innerHeight - rect.top + 4,
        left,
        width,
        maxHeight: Math.min(340, Math.max(180, spaceAbove - 4)),
      });
    } else {
      setMenuStyle({
        top: rect.bottom + 4,
        left,
        width,
        maxHeight: Math.min(340, Math.max(180, spaceBelow - 4)),
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
  }, [open, values.length, reposition]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (containerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onScrollOrResize = (event: Event) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) return;
      reposition();
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, reposition]);

  const byId = useMemo(() => new Map(candidates.map(item => [item.id, item])), [candidates]);
  const selectedSet = useMemo(() => new Set(values), [values]);
  const selectedItems = useMemo(
    () => values.map(id => byId.get(id)).filter((item): item is ReviewProvision => Boolean(item)),
    [values, byId],
  );

  // Rank citation/label matches ahead of body-text mentions so typing "Article 63" puts Article 63 first.
  const matches = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return candidates.slice(0, MAX_RESULTS);
    const tierExact: ReviewProvision[] = [];
    const tierTitle: ReviewProvision[] = [];
    const tierPath: ReviewProvision[] = [];
    const tierText: ReviewProvision[] = [];
    for (const item of candidates) {
      const title = label(item).toLowerCase();
      if (title === needle || title.startsWith(`${needle} `) || title.startsWith(`${needle}(`) || title.startsWith(`${needle},`)) {
        tierExact.push(item);
      } else if (title.includes(needle)) {
        tierTitle.push(item);
      } else if ((item.citation?.path ?? []).join(" ").toLowerCase().includes(needle)) {
        tierPath.push(item);
      } else if (item.text.slice(0, 240).toLowerCase().includes(needle)) {
        tierText.push(item);
      }
    }
    return [...tierExact, ...tierTitle, ...tierPath, ...tierText].slice(0, MAX_RESULTS);
  }, [candidates, label, search]);

  const toggle = (id: string) => {
    if (selectedSet.has(id)) onChange(values.filter(item => item !== id));
    else onChange([...values, id]);
  };

  const menu = open && menuStyle ? createPortal(
    <div
      ref={menuRef}
      style={{
        position: "fixed",
        top: menuStyle.top,
        bottom: menuStyle.bottom,
        left: menuStyle.left,
        width: menuStyle.width,
        maxHeight: menuStyle.maxHeight,
      }}
      className="z-[9999] flex flex-col overflow-hidden rounded-lg border border-[rgba(16,24,40,0.14)] bg-white shadow-xl"
    >
      <div className="flex shrink-0 items-center gap-1.5 border-b border-[rgba(16,24,40,0.06)] px-2.5 py-2">
        <Search className="h-3.5 w-3.5 shrink-0 text-[#98A2B3]" />
        <input
          ref={inputRef}
          type="text"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}
          placeholder="Search articles to add/remove (e.g. Article 63)…"
          className="w-full bg-transparent text-[12px] text-[#1a1a1a] outline-none placeholder:text-[#98A2B3]"
        />
        {search && (
          <button type="button" onClick={() => setSearch("")} className="text-[#98A2B3] hover:text-[#475467]">
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto py-1">
        <li>
          <button
            type="button"
            onClick={() => { onChange([]); setOpen(false); }}
            className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-[#F5F6FF] ${
              values.length === 0 ? "bg-[#EEF2FF] font-medium text-[#4F5BD9]" : "text-[#475467]"
            }`}
          >
            <Globe className="h-3.5 w-3.5 shrink-0" />
            <span>Outside this document (external law)</span>
          </button>
        </li>
        <li className="my-1 border-t border-[rgba(16,24,40,0.06)]" />
        {matches.length === 0 ? (
          <li className="px-2.5 py-3 text-center text-[11.5px] text-[#98A2B3]">No matching articles found</li>
        ) : matches.map(provision => {
          const preview = snippet(provision);
          const active = selectedSet.has(provision.id);
          return (
            <li key={provision.id}>
              <button
                type="button"
                onClick={() => toggle(provision.id)}
                className={`flex w-full items-start gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-[#F5F6FF] ${
                  active ? "bg-[#EEF2FF]/70" : ""
                }`}
              >
                <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                  active
                    ? "border-[#4F5BD9] bg-[#4F5BD9] text-white"
                    : "border-[#D0D5DD] bg-white"
                }`}>
                  {active && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`block truncate text-[12px] font-medium ${active ? "text-[#4F5BD9]" : "text-[#1a1a1a]"}`}>
                    {label(provision)}
                  </span>
                  {preview && <span className="block truncate text-[11px] text-[#667085]">{preview}</span>}
                </span>
              </button>
            </li>
          );
        })}
        {matches.length === MAX_RESULTS && (
          <li className="px-2.5 py-1 text-center text-[11px] text-[#98A2B3]">Type to narrow results further…</li>
        )}
      </ul>
      <div className="flex shrink-0 items-center justify-between border-t border-[rgba(16,24,40,0.06)] bg-[#FCFCFD] px-2.5 py-1.5 text-[11.5px]">
        <span className="text-[#667085]">
          {values.length === 0 ? "External / no internal target" : `${values.length} article${values.length === 1 ? "" : "s"} selected`}
        </span>
        <div className="flex items-center gap-2">
          {values.length > 0 && (
            <button type="button" onClick={() => onChange([])} className="text-[#667085] hover:text-[#B54A45]">
              Clear
            </button>
          )}
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-md bg-[#4F5BD9] px-2 py-0.5 font-medium text-white hover:bg-[#434EC4]"
          >
            Done
          </button>
        </div>
      </div>
    </div>,
    document.body,
  ) : null;

  return (
    <div ref={containerRef} className="relative">
      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-label="Target articles"
        aria-expanded={open}
        onClick={() => { if (!disabled) { setOpen(v => !v); setSearch(""); } }}
        onKeyDown={(event) => {
          if (!disabled && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            setOpen(v => !v);
            setSearch("");
          }
        }}
        className={`${FIELD_CLASS} flex min-h-[34px] cursor-pointer items-center justify-between gap-2 py-1`}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {selectedItems.length === 0 ? (
            <span className="inline-flex items-center gap-1.5 truncate text-[12px] text-[#475467]">
              <Globe className="h-3.5 w-3.5 shrink-0 text-[#667085]" />
              <span className="truncate">Outside this document (external law)</span>
            </span>
          ) : selectedItems.map(item => (
            <span
              key={item.id}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-[rgba(79,91,217,0.22)] bg-[#F5F6FF] px-1.5 py-0.5 text-[11.5px] font-medium text-[#4F5BD9]"
            >
              <span className="truncate">{label(item)}</span>
              {!disabled && (
                <button
                  type="button"
                  aria-label={`Remove ${label(item)}`}
                  onClick={(event) => { event.stopPropagation(); toggle(item.id); }}
                  className="rounded hover:bg-[rgba(79,91,217,0.15)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </span>
          ))}
        </div>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#98A2B3]" />
      </div>
      {menu}
    </div>
  );
}

interface AddLinkFormProps {
  sourceProvisionId: string;
  initialMention?: string;
  candidates: ReviewProvision[];
  busy: boolean;
  label: (provision: ReviewProvision) => string;
  snippet: (provision: ReviewProvision) => string;
  kindLabel: (kind: string) => string;
  onAdd: (input: RelationCreateInput) => Promise<boolean>;
  onCancel: () => void;
}

/** Inline form to add a missing relation (targeting one, many, or external laws). */
export function AddLinkForm({
  sourceProvisionId, initialMention = "", candidates, busy, label, snippet, kindLabel, onAdd, onCancel,
}: AddLinkFormProps) {
  const [mention, setMention] = useState(initialMention);
  const [kind, setKind] = useState<string>("refers_to");
  const [targets, setTargets] = useState<string[]>([]);
  const [extLaw, setExtLaw] = useState("");
  const [extProvision, setExtProvision] = useState("");
  const [condition, setCondition] = useState("");
  const [reason, setReason] = useState("");

  const isExternal = targets.length === 0;
  const showCondition = CONDITIONAL_KINDS.has(kind);
  const canSubmit = mention.trim().length > 0 && (!isExternal || extLaw.trim().length > 0 || kind !== "external_reference");

  const handleSubmit = async () => {
    const trimmedMention = mention.trim();
    if (!trimmedMention) return;
    const externalTarget: ExternalTargetHint | null = isExternal && extLaw.trim()
      ? { instrumentHint: extLaw.trim(), provisionHint: extProvision.trim() || null }
      : null;
    const ok = await onAdd({
      sourceProvisionId,
      kind,
      exactMention: trimmedMention,
      targetProvisionIds: targets,
      externalTarget,
      conditionText: showCondition && condition.trim() ? condition.trim() : null,
      approve: true,
      reason: reason.trim() || "Added missing link during review",
    });
    if (ok) onCancel();
  };

  return (
    <div className="mt-3 rounded-lg border border-[rgba(79,91,217,0.22)] bg-[#FAFBFD] p-3">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#1a1a1a]">
          <Plus className="h-3.5 w-3.5 text-[#4F5BD9]" /> Add missing link
        </span>
        <button type="button" className="text-[#98A2B3] hover:text-[#475467]" onClick={onCancel} aria-label="Close">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="space-y-2.5">
        <div>
          <label className="mb-1 block text-[11px] font-medium text-[#475467]">
            Phrase in this article <span className="text-[#D9534F]">*</span>
          </label>
          <input
            type="text"
            className={FIELD_CLASS}
            placeholder="e.g. Articles 13 and 14"
            value={mention}
            onChange={(event) => setMention(event.target.value)}
            disabled={busy}
          />
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[#475467]">Relation type</label>
            <select
              className={FIELD_CLASS}
              value={kind}
              aria-label="New link type"
              disabled={busy}
              onChange={(event) => setKind(event.target.value)}
            >
              {LINK_KINDS.map(option => (
                <option key={option} value={option}>{kindLabel(option)}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[#475467]">Target article(s)</label>
            <TargetProvisionPicker
              values={targets}
              candidates={candidates}
              label={label}
              snippet={snippet}
              onChange={(next) => {
                setTargets(next);
                if (next.length > 0 && kind === "external_reference") setKind("refers_to");
              }}
              disabled={busy}
            />
          </div>
        </div>

        {isExternal && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#475467]">External law / instrument name</label>
              <input
                type="text"
                className={FIELD_CLASS}
                placeholder="e.g. Regulation (EU) 2016/679"
                value={extLaw}
                onChange={(event) => setExtLaw(event.target.value)}
                disabled={busy}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#475467]">External provision (optional)</label>
              <input
                type="text"
                className={FIELD_CLASS}
                placeholder="e.g. Article 6(1)"
                value={extProvision}
                onChange={(event) => setExtProvision(event.target.value)}
                disabled={busy}
              />
            </div>
          </div>
        )}

        {showCondition && (
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[#475467]">Condition / scope note (optional)</label>
            <input
              type="text"
              className={FIELD_CLASS}
              placeholder="e.g. only when notified by Central Government"
              value={condition}
              onChange={(event) => setCondition(event.target.value)}
              disabled={busy}
            />
          </div>
        )}

        <div>
          <label className="mb-1 block text-[11px] font-medium text-[#475467]">Audit note (optional)</label>
          <input
            type="text"
            className={FIELD_CLASS}
            placeholder="Added missing link during review"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            disabled={busy}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <button
            type="button"
            className="vlt-btn-primary h-7 px-3 text-[12px]"
            disabled={busy || !canSubmit}
            onClick={() => void handleSubmit()}
          >
            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
            Add &amp; approve link
          </button>
          <button type="button" className="vlt-btn-ghost h-7 px-2.5 text-[12px]" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

interface LinkActionsProps {
  sourceProvisionId: string;
  reference: ReviewReference;
  candidates: ReviewProvision[];
  busy: boolean;
  label: (provision: ReviewProvision) => string;
  snippet: (provision: ReviewProvision) => string;
  kindLabel: (kind: string) => string;
  onDecide: (decision: "approve" | "reject", reason: string) => Promise<boolean>;
  onFix: (change: RelationFixChanges, reason: string) => Promise<boolean>;
  onCreate: (input: RelationCreateInput) => Promise<boolean>;
}

/**
 * Actions for every link before baseline lock: flagged/legal-effect links show prominent review prompts, while
 * clean, approved, and dismissed links stay visually quiet with inline Edit / Dismiss / Restore controls.
 */
export function LinkActions({
  sourceProvisionId, reference, candidates, busy, label, snippet, kindLabel, onDecide, onFix, onCreate,
}: LinkActionsProps) {
  const [fixing, setFixing] = useState(false);
  const isUnstored = reference.edges.length === 0;
  const activeEdges = reference.edges.filter(edge => edge.latest_review?.decision !== "reject");
  const displayEdges = activeEdges.length ? activeEdges : reference.edges;
  const currentTargets = useMemo(() => {
    if (displayEdges.length) {
      return [...new Set(displayEdges.map(edge => edge.target_provision_id).filter((id): id is string => Boolean(id)))];
    }
    return [...new Set(reference.targets.map(item => item.id))];
  }, [displayEdges, reference.targets]);
  const storedKind = (LINK_KINDS as readonly string[]).includes(reference.displayType)
    ? reference.displayType : (displayEdges[0]?.kind ?? "refers_to");
  const initialExtLaw = reference.externalTarget?.instrumentHint ?? "";
  const initialExtProvision = reference.externalTarget?.provisionHint ?? "";
  const initialCondition = reference.semanticCondition ?? "";

  const [kind, setKind] = useState(storedKind);
  const [targets, setTargets] = useState<string[]>(currentTargets);
  const [mention, setMention] = useState(reference.exactMention);
  const [extLaw, setExtLaw] = useState(initialExtLaw);
  const [extProvision, setExtProvision] = useState(initialExtProvision);
  const [condition, setCondition] = useState(initialCondition);

  const openEditor = () => {
    setKind(storedKind);
    setTargets(currentTargets);
    setMention(reference.exactMention);
    setExtLaw(initialExtLaw);
    setExtProvision(initialExtProvision);
    setCondition(initialCondition);
    setFixing(true);
  };

  const isExternal = targets.length === 0;
  const showCondition = CONDITIONAL_KINDS.has(kind) || Boolean(initialCondition);
  const trimmedMention = mention.trim();
  const nextExtTarget: ExternalTargetHint | null = isExternal && extLaw.trim()
    ? { instrumentHint: extLaw.trim(), provisionHint: extProvision.trim() || null }
    : null;
  const targetsChanged = !sameIds(targets, currentTargets);
  const extChanged = isExternal && (
    extLaw.trim() !== initialExtLaw || extProvision.trim() !== initialExtProvision
  );
  const changed = isUnstored ||
    kind !== storedKind ||
    targetsChanged ||
    (trimmedMention.length > 0 && trimmedMention !== reference.exactMention) ||
    (condition.trim() !== initialCondition) ||
    extChanged;

  const save = async (approve: boolean) => {
    if (!trimmedMention) return;
    if (isUnstored) {
      const ok = await onCreate({
        sourceProvisionId,
        kind,
        exactMention: trimmedMention,
        targetProvisionIds: targets,
        externalTarget: nextExtTarget,
        conditionText: condition.trim() || null,
        approve,
        reason: "Saved corrected link from unstored extraction",
      });
      if (ok) setFixing(false);
      return;
    }

    const change: RelationFixChanges = {};
    const parts: string[] = [];
    if (kind !== storedKind) { change.kind = kind; parts.push(`type → ${kindLabel(kind)}`); }
    if (targetsChanged) {
      change.targetProvisionIds = targets;
      parts.push(targets.length === 0 ? "marked outside document"
        : targets.length === 1 ? "target updated" : `targets updated (${targets.length})`);
    }
    if (trimmedMention !== reference.exactMention) {
      change.exactMention = trimmedMention;
      parts.push("mention updated");
    }
    if (condition.trim() !== initialCondition) {
      change.conditionText = condition.trim() || null;
      parts.push("condition updated");
    }
    if (extChanged) {
      change.externalTarget = nextExtTarget;
      parts.push("external reference updated");
    }
    if (approve) change.approve = true;
    const reason = parts.length ? `Link corrected: ${parts.join(", ")}` : "Link checked against the PDF";
    if (await onFix(change, reason)) setFixing(false);
  };

  if (fixing) {
    return (
      <div className="mt-2 rounded-md border border-[rgba(79,91,217,0.22)] bg-[#FAFBFD] px-3 py-2.5">
        <div className="space-y-2.5">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[#475467]">Mention phrase</label>
            <input
              type="text"
              className={FIELD_CLASS}
              value={mention}
              disabled={busy}
              onChange={(event) => setMention(event.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#475467]">Relation type</label>
              <select
                className={FIELD_CLASS}
                value={kind}
                aria-label="Link type"
                disabled={busy}
                onChange={(event) => setKind(event.target.value)}
              >
                {(LINK_KINDS.includes(storedKind as never) ? LINK_KINDS : [storedKind, ...LINK_KINDS]).map(option => (
                  <option key={option} value={option}>{kindLabel(option)}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#475467]">Target article(s)</label>
              <TargetProvisionPicker
                values={targets}
                candidates={candidates}
                label={label}
                snippet={snippet}
                disabled={busy}
                onChange={(next) => {
                  setTargets(next);
                  if (next.length > 0 && kind === "external_reference") setKind("refers_to");
                }}
              />
            </div>
          </div>

          {isExternal && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#475467]">External law name</label>
                <input
                  type="text"
                  className={FIELD_CLASS}
                  placeholder="e.g. Regulation (EU) 2016/679"
                  value={extLaw}
                  disabled={busy}
                  onChange={(event) => setExtLaw(event.target.value)}
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#475467]">External provision (optional)</label>
                <input
                  type="text"
                  className={FIELD_CLASS}
                  placeholder="e.g. Article 55"
                  value={extProvision}
                  disabled={busy}
                  onChange={(event) => setExtProvision(event.target.value)}
                />
              </div>
            </div>
          )}

          {showCondition && (
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#475467]">Condition / scope note (optional)</label>
              <input
                type="text"
                className={FIELD_CLASS}
                placeholder="Condition under which this link applies"
                value={condition}
                disabled={busy}
                onChange={(event) => setCondition(event.target.value)}
              />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <button
              type="button"
              className="vlt-btn-primary h-7 px-2.5 text-[12px]"
              disabled={busy || !changed || !trimmedMention}
              onClick={() => void save(true)}
            >
              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
              Save &amp; approve
            </button>
            {!isUnstored && (
              <button
                type="button"
                className="vlt-btn-ghost h-7 px-2.5 text-[12px]"
                disabled={busy || !changed || !trimmedMention}
                onClick={() => void save(false)}
              >
                Save only
              </button>
            )}
            <button
              type="button"
              className="vlt-btn-ghost h-7 px-2.5 text-[12px]"
              disabled={busy}
              onClick={() => setFixing(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (reference.linkState === "needs_decision") {
    return (
      <div className="mt-2 rounded-md border border-[#F3E2C2] bg-[#FFFDF8] px-2.5 py-2">
        {reference.decisionReason && <p className="text-[11.5px] text-[#8A5A14]">{REASONS[reference.decisionReason]}</p>}
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <button type="button" className="vlt-btn-ghost h-7 px-2.5 text-[12px]" disabled={busy}
            onClick={() => void onDecide("approve", "Link checked against the PDF")}>
            <Check className="h-3 w-3" /> Approve link
          </button>
          <button type="button" className="vlt-btn-ghost h-7 px-2.5 text-[12px]" disabled={busy}
            onClick={openEditor}>
            <Wrench className="h-3 w-3" /> Fix
          </button>
          <button type="button" className="vlt-btn-ghost h-7 px-2.5 text-[12px]" disabled={busy}
            onClick={() => void onDecide("reject", "Not a valid link")}>
            <X className="h-3 w-3" /> Dismiss
          </button>
        </div>
      </div>
    );
  }

  if (reference.linkState === "approved") {
    return (
      <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11.5px]">
        <span className="inline-flex items-center gap-1 font-medium text-[#2F7E74]">
          <Check className="h-3 w-3" /> Link approved
        </span>
        <button type="button" disabled={busy} onClick={openEditor}
          className="inline-flex items-center gap-1 font-medium text-[#667085] hover:text-[#4F5BD9]">
          <Pencil className="h-3 w-3" /> Edit
        </button>
        <button type="button" disabled={busy}
          onClick={() => void onDecide("reject", "Dismissed during review")}
          className="inline-flex items-center gap-1 font-medium text-[#667085] hover:text-[#B54A45]">
          <X className="h-3 w-3" /> Dismiss
        </button>
      </div>
    );
  }

  if (reference.linkState === "dismissed") {
    return (
      <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11.5px]">
        <span className="font-medium text-[#98A2B3]">Dismissed · left out of the baseline</span>
        <button type="button" disabled={busy}
          onClick={() => void onDecide("approve", "Restored during review")}
          className="inline-flex items-center gap-1 font-medium text-[#4F5BD9] hover:underline">
          <RotateCcw className="h-3 w-3" /> Restore
        </button>
        <button type="button" disabled={busy} onClick={openEditor}
          className="inline-flex items-center gap-1 font-medium text-[#667085] hover:text-[#4F5BD9]">
          <Pencil className="h-3 w-3" /> Edit
        </button>
      </div>
    );
  }

  if (reference.linkState === "unstored") {
    return (
      <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11.5px]">
        <button type="button" disabled={busy} onClick={openEditor}
          className="inline-flex items-center gap-1 font-medium text-[#667085] hover:text-[#4F5BD9]">
          <Wrench className="h-3 w-3" /> Fix &amp; save link
        </button>
      </div>
    );
  }

  // Accepted (clean, unflagged plain link): stays visually quiet, while still editable or dismissible before lock.
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11.5px]">
      <button type="button" disabled={busy} onClick={openEditor}
        className="inline-flex items-center gap-1 font-medium text-[#667085] hover:text-[#4F5BD9]">
        <Pencil className="h-3 w-3" /> Edit
      </button>
      <button type="button" disabled={busy}
        onClick={() => void onDecide("reject", "Not a valid link")}
        className="inline-flex items-center gap-1 font-medium text-[#667085] hover:text-[#B54A45]">
        <X className="h-3 w-3" /> Dismiss
      </button>
    </div>
  );
}
