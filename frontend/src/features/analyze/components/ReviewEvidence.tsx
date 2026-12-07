import { useState } from "react";
import { BookOpen, ChevronDown } from "lucide-react";
import type { AnalysisCoverage, EvidenceCitation } from "../types";

export function CoverageSummary({ coverage }: { coverage: AnalysisCoverage }) {
  const read = coverage.documents.filter(doc => doc.read.length || (doc.checkedInFull && doc.usedForCheck !== undefined));
  const details = [
    ...read.map(doc => `${doc.name}: ${doc.checkedInFull && doc.usedForCheck !== undefined
      ? `All ${doc.pages ?? ""} pages read` : doc.read.join(", ")}`),
    ...coverage.searches.map(search => `Searched ${search.docName} for “${search.terms.join("”, “")}” · ${search.hits} results returned`),
    ...coverage.rules.map(rule => `${rule.count} recorded ${rule.count === 1 ? "check" : "checks"} · ${rule.against}`),
  ];
  const summary = [
    read.length ? `Read passages in ${read.length} ${read.length === 1 ? "document" : "documents"}` : null,
    coverage.searches.length ? `${coverage.searches.length} ${coverage.searches.length === 1 ? "search" : "searches"}` : null,
    coverage.rules.length ? `${coverage.rules.reduce((sum, row) => sum + row.count, 0)} recorded checks` : null,
    coverage.quotesVerified ? `${coverage.quotesVerified} ${coverage.quotesVerified === 1 ? "quote" : "quotes"} verified` : null,
    coverage.side ? `Side: ${coverage.side}` : null,
  ].filter(Boolean).join(" · ");
  if (!summary && !coverage.notChecked.length) return null;
  return (
    <details className="group mb-3 rounded-lg border border-[#EAECF0] bg-[#F9FAFB] px-3 py-2 text-xs text-[#475467]">
      <summary className="flex cursor-pointer list-none items-start gap-2 leading-5 [&::-webkit-details-marker]:hidden">
        <span className="flex-1">
          {summary && <span className="block">{summary}</span>}
          {coverage.notChecked.length > 0 && <span className="block font-medium text-[#854B0B]">Not checked · {coverage.notChecked[0]}{coverage.notChecked.length > 1 ? ` and ${coverage.notChecked.length - 1} more` : ""}</span>}
        </span>
        <ChevronDown className="mt-0.5 size-4 shrink-0 group-open:rotate-180" aria-hidden="true" />
      </summary>
      <ul className="mt-2 space-y-1 border-t border-[#EAECF0] pt-2 leading-5">
        {details.map((detail, index) => <li key={index}>{detail}</li>)}
        {coverage.notChecked.map((limit, index) => <li key={`limit-${index}`} className="text-[#854B0B]">Not checked · {limit}</li>)}
      </ul>
    </details>
  );
}

/**
 * Step 3 (plan): next steps under a review answer. Each button sends a fixed follow-up in the same chat, so the agent
 * does the work and records it (a redline is still checked by code before it is shown).
 */
export function FindingActions({ onSend, disabled }: { onSend: (text: string) => void; disabled?: boolean }) {
  const actions = [
    { label: "Show only the issues", text: "Show only the yellow and red positions, with the quote, why each matters for our side, and the fallback." },
    { label: "Propose a redline", text: "Propose a redline for each yellow and red position, based on the recorded results." },
    { label: "Draft an email to the other side", text: "Draft an email to the other side asking for the changes to the yellow and red positions, in plain words." },
  ];
  return (
    <div className="no-print mt-3 flex flex-wrap gap-1.5" aria-label="Next steps">
      {actions.map(a => (
        <button key={a.label} type="button" disabled={disabled} onClick={() => onSend(a.text)}
          className="rounded-md border border-[#E4E7EC] bg-white px-2 py-1 text-xs text-[#4146A6] hover:bg-[#F3F4FF] disabled:opacity-50">
          {a.label}
        </button>
      ))}
    </div>
  );
}

const INITIAL_CITATIONS_SHOWN = 6;

export function CitationButtons({ citations, onOpen }: { citations: EvidenceCitation[]; onOpen: (citation: EvidenceCitation) => void }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? citations : citations.slice(0, INITIAL_CITATIONS_SHOWN);
  const hiddenCount = citations.length - visible.length;

  return (
    <div className="no-print mt-3.5" aria-label="Verified document citations">
      <div className="flex flex-wrap items-center gap-2">
        {visible.map((citation) => (
          <button
            key={citation.id}
            type="button"
            title={`${citation.docName} · ${citation.where}`}
            data-citation-id={citation.id}
            data-doc={citation.docName}
            data-pointer={citation.where}
            data-quote={citation.text}
            onClick={() => onOpen(citation)}
            className="md-citation-card group relative inline-flex max-w-[240px] cursor-pointer items-center gap-2 rounded-xl border border-[#EAECF0] bg-white px-2.5 py-1.5 text-left shadow-[0_1px_2px_rgba(16,24,40,0.03)] transition-all hover:border-[#C7D2FE] hover:bg-[#F8FAFF]"
          >
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[#EEF2FF] text-[#4F5BD9] transition-colors group-hover:bg-[#4F5BD9] group-hover:text-white">
              <BookOpen className="h-3.5 w-3.5" strokeWidth={1.9} aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[12px] font-semibold leading-tight text-[#101828]">
                {citation.where}
              </span>
              <span className="mt-0.5 block truncate text-[10.5px] leading-tight text-[#667085]">
                {citation.docName}
              </span>
            </span>
          </button>
        ))}
        {citations.length > INITIAL_CITATIONS_SHOWN && (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex h-[38px] cursor-pointer items-center rounded-xl border border-[#EAECF0] bg-[#F9FAFB] px-3 text-[12px] font-medium text-[#4F5BD9] transition-colors hover:border-[#C7D2FE] hover:bg-[#EEF2FF]"
          >
            {expanded ? "Show less" : `+${hiddenCount} more`}
          </button>
        )}
      </div>
    </div>
  );
}
