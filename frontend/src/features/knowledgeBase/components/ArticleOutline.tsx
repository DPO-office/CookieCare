import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, Search, X } from "lucide-react";
import { ARTICLE_FILTERS } from "../constants";
import { flagLabel, flagsOf, hasBlocking } from "../flags";
import { isApproved, provisionTitle } from "../hooks/useReviewWorkspace";
import type { ArticleFilter, ReviewProvision } from "../types";

/** Headings that group units; their children are always listed. */
const GROUPS = new Set(["chapter", "part", "title", "division"]);
/** Top-level unit kinds that already carry a clear title in the outline. */
const MAIN_UNITS = new Set(["preamble", "recital", "section", "article", "rule", "schedule", "annex", "table"]);

/** Starting words after a sub-item's printed marker or heading: "( a ) 'child' means..." -> "'child' means...". */
function snippet(provision: ReviewProvision): string {
  let text = provision.text.replace(/\s+/gu, " ").trim();
  text = text.replace(/^(?:\d+[A-Z]*(?:\.\d+)*\.\s*)?(?:\(\s*[\w.]+\s*\)\s*)+/u, "");
  text = text.replace(/^\d+[A-Z]*\.\s+/u, "");
  const title = provisionTitle(provision).trim();
  if (title && /^[A-Za-z]/.test(title)) {
    const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`^${escaped}\\.?\\s*(?:[-–—:]\\s*)?`, "iu"), "");
  }
  return text.trim();
}

interface ArticleOutlineProps {
  provisions: ReviewProvision[];
  visible: ReviewProvision[];
  selectedId: string | null;
  depth: Map<string, number>;
  filter: ArticleFilter;
  counts: Record<ArticleFilter, number>;
  approved: number;
  causes: Array<{ code: string; severity: "blocking" | "advisory"; count: number }>;
  cause: string | null;
  query: string;
  onFilter: (filter: ArticleFilter) => void;
  onCause: (cause: string | null) => void;
  onQuery: (query: string) => void;
  onSelect: (id: string) => void;
}

function StatusMark({ provision }: { provision: ReviewProvision }) {
  const decision = provision.latest_review?.decision;
  if (decision === "approve") return <Check className="h-3.5 w-3.5 shrink-0 text-[#3D9B8F]" strokeWidth={2.5} aria-label="Approved" />;
  if (decision === "reject") return <X className="h-3.5 w-3.5 shrink-0 text-[#B54A45]" strokeWidth={2.5} aria-label="Rejected" />;
  if (decision === "request_changes") return <span className="h-2 w-2 shrink-0 rounded-full bg-[#C9843A]" aria-label="Changes requested" />;
  if (hasBlocking(provision) || provision.reconstruction_status !== "complete")
    return <span className="h-2 w-2 shrink-0 rounded-full bg-[#D9534F]" aria-label="Needs a look" />;
  if (flagsOf(provision).length) return <span className="h-2 w-2 shrink-0 rounded-full border-[1.5px] border-[#E4A951]" aria-label="Minor note" />;
  return null;
}

export const ArticleOutline = memo(function ArticleOutline({ provisions, visible, selectedId, depth, filter, counts, approved, causes, cause, query,
  onFilter, onCause, onQuery, onSelect }: ArticleOutlineProps) {
  // Sections open with the item being reviewed; the chevron opens or closes any one by hand.
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const toggle = (id: string, isOpen: boolean) => {
    setOpened(current => { const next = new Set(current); if (isOpen) next.delete(id); else next.add(id); return next; });
    setClosed(current => { const next = new Set(current); if (isOpen) next.add(id); else next.delete(id); return next; });
  };
  const pct = counts.all ? Math.round((approved / counts.all) * 100) : 0;
  const tree = filter === "all" && !query.trim();
  const listRef = useRef<HTMLUListElement>(null);

  const byId = useMemo(() => new Map(provisions.map(p => [p.id, p])), [provisions]);

  // Precompute cleaned preview snippets once per provisions array (avoids compiling new RegExp per row on every render).
  const snippetsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of provisions) {
      const parent = p.parent_id ? byId.get(p.parent_id) : undefined;
      const isMainSection = !parent || GROUPS.has(parent.kind) || MAIN_UNITS.has(p.kind);
      if (!isMainSection) map.set(p.id, snippet(p));
    }
    return map;
  }, [provisions, byId]);

  // A document tree: units always, sub-items only under the unit being reviewed.
  const rows = useMemo(() => {
    if (!tree) return visible;
    const open = new Set<string>(opened);
    const path = new Set<string>();
    for (let at = selectedId ? byId.get(selectedId) : undefined; at && !path.has(at.id); at = at.parent_id ? byId.get(at.parent_id) : undefined)
      path.add(at.id);
    for (const id of path) open.add(id);
    for (const id of closed) open.delete(id);
    const shown = (p: ReviewProvision, seen = new Set<string>()): boolean => {
      const parent = p.parent_id ? byId.get(p.parent_id) : undefined;
      if (!parent || seen.has(parent.id)) return true;
      seen.add(parent.id);
      return (GROUPS.has(parent.kind) || open.has(parent.id)) && shown(parent, seen);
    };
    return provisions.filter(p => shown(p));
  }, [tree, visible, provisions, byId, selectedId, opened, closed]);

  // O(N) set lookup instead of O(N^2) rows.some(...) inside rows.map(...).
  const openParentIds = useMemo(() => {
    const set = new Set<string>();
    for (const row of rows) {
      if (row.parent_id) set.add(row.parent_id);
    }
    return set;
  }, [rows]);
  const parents = useMemo(() => new Set(provisions.map(p => p.parent_id).filter(Boolean)), [provisions]);
  const top = useMemo(() => (rows.length ? Math.min(...rows.map(p => depth.get(p.id) ?? 0)) : 0), [rows, depth]);

  // A new selection reopens the path to it, so moving with J/K never hides the item being reviewed.
  useEffect(() => {
    setClosed(prev => (prev.size ? new Set() : prev));
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selectedId]);

  return (
    <aside className="flex min-h-0 min-w-0 flex-col overflow-hidden border-r border-[rgba(16,24,40,0.06)] bg-[#FCFCFD]">
      <div className="space-y-3 px-4 pb-3 pt-4">
        <div>
          <p className="text-[16px] font-semibold tracking-[-0.02em] text-[#1a1a1a]">Articles</p>
          <div className="mt-2.5 flex items-center gap-2.5">
            <div className="h-2 flex-1 overflow-hidden rounded-full bg-[#EEF0F5]">
              <div className="h-full rounded-full bg-gradient-to-r from-[#8e98ff] to-[#606beb] transition-all duration-500"
                style={{ width: `${Math.max(pct, approved ? 2 : 0)}%` }} />
            </div>
            <p className="shrink-0 text-[13px] tabular-nums text-dark-200"><span className="font-semibold text-[#1a1a1a]">{approved}</span> / {counts.all}</p>
          </div>
          <p className="mt-1 text-[11.5px] text-[#98A2B3]">{pct}% approved</p>
        </div>
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#98A2B3]" />
          <input className="vlt-search" placeholder="Search" value={query} onChange={(event) => onQuery(event.target.value)} />
        </div>
        {/* 2x2 filter tabs so labels and counts never clip in the narrow sidebar. */}
        <div className="grid grid-cols-2 gap-0.5 rounded-lg bg-[#F2F4F7] p-0.5" role="tablist">
          {ARTICLE_FILTERS.map((item) => (
            <button key={item.id} type="button" role="tab" aria-selected={filter === item.id}
              className={`flex min-w-0 items-center justify-between gap-1 rounded-[6px] px-2.5 py-1.5 text-[11.5px] font-medium transition-colors ${
                filter === item.id ? "bg-white text-[#1a1a1a] shadow-[0_1px_2px_rgba(16,24,40,0.08)]" : "text-dark-200 hover:text-[#1a1a1a]"}`}
              onClick={() => onFilter(item.id)}>
              <span className="truncate">{item.label}</span>
              <span className={`shrink-0 tabular-nums ${item.id === "flagged" && counts.flagged ? "text-[#B54A45]" : "opacity-55"}`}>{counts[item.id]}</span>
            </button>
          ))}
        </div>
        {filter === "flagged" && causes.length > 1 && (
          <select className="w-full rounded-lg border border-[rgba(16,24,40,0.08)] bg-white px-2.5 py-1.5 text-[12px] text-[#344054]"
            value={cause ?? ""} onChange={(event) => onCause(event.target.value || null)} aria-label="Kind of problem">
            <option value="">Every kind of problem</option>
            {causes.map((item) => <option key={item.code} value={item.code}>{flagLabel(item.code)} · {item.count}</option>)}
          </select>
        )}
      </div>
      <ul ref={listRef} className="min-h-0 flex-1 overflow-y-auto border-t border-[rgba(16,24,40,0.06)] py-1.5" style={{ contain: "layout style" }} role="listbox" aria-label="Articles">
        {rows.length === 0 && (
          <li className="px-4 py-10 text-center text-[12px] text-dark-200">
            {filter === "flagged" ? "Nothing flagged. Every automatic check passed or was reviewed." : "No articles here."}
          </li>
        )}
        {rows.map((provision) => {
          const active = provision.id === selectedId;
          const level = tree ? Math.min((depth.get(provision.id) ?? 0) - top, 4) : 0;
          if (tree && GROUPS.has(provision.kind)) {
            return (
              <li key={provision.id} role="option" aria-selected={active}>
                <button type="button" onClick={() => onSelect(provision.id)}
                  className={`flex w-full items-center gap-2 px-4 pb-1 pt-3 text-left text-[10.5px] font-semibold uppercase tracking-[0.08em] ${
                    active ? "text-[#4F5BD9]" : "text-[#98A2B3] hover:text-[#667085]"}`}>
                  <span className="truncate">{provisionTitle(provision)}</span>
                  <span className="ml-auto"><StatusMark provision={provision} /></span>
                </button>
              </li>
            );
          }
          const expandable = tree && parents.has(provision.id);
          const expanded = expandable && openParentIds.has(provision.id);
          const preview = snippetsById.get(provision.id) ?? "";
          return (
            <li key={provision.id} role="option" aria-selected={active}>
              <button type="button" onClick={() => onSelect(provision.id)}
                className={`flex w-full min-w-0 items-center gap-1.5 py-[7px] pr-3 text-left text-[12.5px] transition-colors ${
                  active ? "bg-[#EEF2FF]" : "hover:bg-[#F4F5F8]"}`}
                style={{ paddingLeft: 10 + level * 12 }}>
                <span role="button" tabIndex={expandable ? 0 : -1} aria-label={expanded ? "Close section" : "Open section"}
                  aria-expanded={expandable ? expanded : undefined}
                  className={`-my-1 flex h-6 w-5 shrink-0 items-center justify-center rounded hover:bg-[#E4E7EC] ${expandable ? "" : "invisible"}`}
                  onClick={(event) => { event.stopPropagation(); if (expandable) toggle(provision.id, expanded); }}
                  onKeyDown={(event) => {
                    if (!expandable || (event.key !== "Enter" && event.key !== " ")) return;
                    event.preventDefault(); event.stopPropagation(); toggle(provision.id, expanded);
                  }}>
                  <ChevronRight className={`h-3.5 w-3.5 text-[#98A2B3] transition-transform ${expanded ? "rotate-90" : ""}`} />
                </span>
                <span className={`${preview ? "shrink-0 max-w-[55%]" : "min-w-0 flex-1"} truncate ${
                  active ? "font-semibold text-[#4F5BD9]" : "font-medium text-[#1a1a1a]"} ${
                  isApproved(provision) && !active ? "opacity-60" : ""}`}>
                  {provisionTitle(provision)}
                </span>
                {preview && (
                  <span className={`min-w-0 flex-1 truncate text-[12px] font-normal ${
                    active ? "text-[#6B76C9]" : "text-[#98A2B3]"} ${isApproved(provision) && !active ? "opacity-60" : ""}`}>
                    {preview}
                  </span>
                )}
                <StatusMark provision={provision} />
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
});
