import { ChevronDown, FileText } from "lucide-react";
import type { IntakeDocument } from "../types";

function QuotedDetails({ title, items }: { title: string; items: IntakeDocument["flows"] }) {
  if (!items.length) return null;
  return (
    <div>
      <h4 className="text-xs font-semibold text-[#344054]">{title}</h4>
      <ul className="mt-1 space-y-2">
        {items.map((item, i) => (
          <li key={i}>
            <p>{item.description}</p>
            <blockquote className="mt-0.5 border-l-2 border-[#D0D5DD] pl-2 text-[#667085]">{item.quote}</blockquote>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function IntakeCard({ document }: { document: IntakeDocument }) {
  const subtitle = [document.documentType?.replace(/^other:\s*/i, ""), document.pages ? `${document.pages} pages` : null]
    .filter(Boolean).join(" · ");
  return (
    <details className="group rounded-xl border border-[#EAECF0] bg-white">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm [&::-webkit-details-marker]:hidden">
        <FileText className="size-4 shrink-0 text-[#667085]" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-[#101828]">{document.name}</span>
          {subtitle && <span className="block truncate text-xs text-[#667085]">{subtitle}</span>}
        </span>
        <ChevronDown className="size-4 shrink-0 text-[#667085] transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="space-y-3 border-t border-[#EAECF0] px-3 py-3 text-sm leading-relaxed text-[#344054]">
        {document.parties.length > 0 && <p><strong>Parties</strong> · {document.parties.map(p => [p.name, p.roles.join(", ")].filter(Boolean).join(" — ")).join(" · ")}</p>}
        {document.governingLaw && <p><strong>Governing law</strong> · {document.governingLaw}</p>}
        {document.governingLawQuote && <blockquote className="border-l-2 border-[#D0D5DD] pl-2 text-[#667085]">{document.governingLawQuote}</blockquote>}
        <QuotedDetails title="Payments and transfers" items={document.flows} />
        <QuotedDetails title="Term and exit" items={document.termAndExit} />
        {document.laws.length > 0 && <p><strong>Legal references</strong> · {document.laws.join(" · ")}</p>}
        {document.references.length > 0 && <p><strong>Referenced documents</strong> · {document.references.join(" · ")}</p>}
        {document.links.some(link => /^https?:\/\//i.test(link.url)) && (
          <ul className="space-y-1">
            {document.links.filter(link => /^https?:\/\//i.test(link.url)).map(link => (
              <li key={link.url}><a className="break-all text-[#4146A6] underline" href={link.url} target="_blank" rel="noreferrer">{link.label || link.url}</a></li>
            ))}
          </ul>
        )}
        {document.missing.length > 0 && (
          <p className="text-[#854B0B]"><strong>References without a matching section in this file</strong> · {document.missing.map(item =>
            item.page ? `${item.name} (p. ${item.page})` : item.name).join(" · ")}</p>
        )}
        {document.warnings.length > 0 && (
          <ul className="space-y-1 text-[#854B0B]">{document.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>
        )}
      </div>
    </details>
  );
}
