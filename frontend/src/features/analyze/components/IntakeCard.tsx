import { BookOpen, ChevronDown, FileText } from "lucide-react";
import type { IntakeDocument } from "../types";

function QuotedDetails({ title, items }: { title: string; items: IntakeDocument["flows"] }) {
  if (!items.length) return null;
  return (
    <div>
      <h4 className="m-0 text-[11.5px] font-semibold text-[#344054]">{title}</h4>
      <ul className="m-0 mt-1 list-none space-y-2 p-0">
        {items.map((item, i) => (
          <li key={i}>
            <p className="m-0">{item.description}</p>
            <blockquote className="m-0 mt-0.5 border-l-2 border-[#D0D5DD] pl-2 text-[#667085]">{item.quote}</blockquote>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function IntakeCard({ document }: { document: IntakeDocument }) {
  const cleanType = document.documentType?.replace(/^other:\s*/i, "");
  const shortType = document.isPlaybook ? "Playbook" : cleanType;
  const subtitle = [shortType, document.pages ? `${document.pages}p` : null].filter(Boolean).join(" · ");
  const fullSubtitle = [cleanType, document.pages ? `${document.pages} pages` : null].filter(Boolean).join(" · ");
  const hasDetails =
    document.parties.length > 0 ||
    Boolean(document.governingLaw) ||
    document.flows.length > 0 ||
    document.termAndExit.length > 0 ||
    document.laws.length > 0 ||
    document.references.length > 0 ||
    document.links.some((link) => /^https?:\/\//i.test(link.url)) ||
    document.missing.length > 0 ||
    document.warnings.length > 0;

  return (
    <details className="group w-auto max-w-[260px] open:w-full open:max-w-[560px] rounded-2xl border border-[#EAECF0] bg-white shadow-[0_1px_2px_rgba(16,24,40,0.04)] transition-colors hover:border-[#C7D2FE]">
      <summary
        title={fullSubtitle ? `${document.name} — ${fullSubtitle}` : document.name}
        className="flex cursor-pointer list-none items-center gap-2.5 px-2.5 py-2 [&::-webkit-details-marker]:hidden"
      >
        <span
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] ${
            document.isPlaybook
              ? "bg-[#FEF3C7] text-[#B45309]"
              : "bg-[#EEF2FF] text-[#4F5BD9]"
          }`}
          aria-hidden="true"
        >
          {document.isPlaybook ? (
            <BookOpen className="h-4 w-4" strokeWidth={1.85} />
          ) : (
            <FileText className="h-4 w-4" strokeWidth={1.85} />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] font-semibold leading-[1.25] text-[#101828]">
            {document.name}
          </span>
          {subtitle && (
            <span className="mt-0.5 block truncate text-[11px] leading-none text-[#667085]">
              {subtitle}
            </span>
          )}
        </span>
        {hasDetails && (
          <ChevronDown
            className="h-3.5 w-3.5 shrink-0 text-[#98A2B3] transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        )}
      </summary>
      {hasDetails && (
        <div className="space-y-2.5 border-t border-[#F2F4F7] px-3.5 py-3 text-[12.5px] leading-relaxed text-[#344054]">
          {cleanType && (
            <p className="m-0">
              <strong className="font-semibold text-[#101828]">Type</strong> · {cleanType}
              {document.pages ? ` (${document.pages} pages)` : ""}
            </p>
          )}
          {document.parties.length > 0 && (
            <p className="m-0">
              <strong className="font-semibold text-[#101828]">Parties</strong> ·{" "}
              {document.parties.map((p) => [p.name, p.roles.join(", ")].filter(Boolean).join(" — ")).join(" · ")}
            </p>
          )}
          {document.governingLaw && (
            <p className="m-0">
              <strong className="font-semibold text-[#101828]">Governing law</strong> · {document.governingLaw}
            </p>
          )}
          {document.governingLawQuote && (
            <blockquote className="m-0 border-l-2 border-[#D0D5DD] pl-2 text-[#667085]">
              {document.governingLawQuote}
            </blockquote>
          )}
          <QuotedDetails title="Payments and transfers" items={document.flows} />
          <QuotedDetails title="Term and exit" items={document.termAndExit} />
          {document.laws.length > 0 && (
            <p className="m-0">
              <strong className="font-semibold text-[#101828]">Legal references</strong> · {document.laws.join(" · ")}
            </p>
          )}
          {document.references.length > 0 && (
            <p className="m-0">
              <strong className="font-semibold text-[#101828]">Referenced documents</strong> ·{" "}
              {document.references.join(" · ")}
            </p>
          )}
          {document.links.some((link) => /^https?:\/\//i.test(link.url)) && (
            <ul className="m-0 list-none space-y-1 p-0">
              {document.links
                .filter((link) => /^https?:\/\//i.test(link.url))
                .map((link) => (
                  <li key={link.url}>
                    <a
                      className="break-all text-[#4F5BD9] underline"
                      href={link.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {link.label || link.url}
                    </a>
                  </li>
                ))}
            </ul>
          )}
          {document.missing.length > 0 && (
            <p className="m-0 text-[#854B0B]">
              <strong>References without a matching section in this file</strong> ·{" "}
              {document.missing.map((item) => (item.page ? `${item.name} (p. ${item.page})` : item.name)).join(" · ")}
            </p>
          )}
          {document.warnings.length > 0 && (
            <ul className="m-0 list-none space-y-1 p-0 text-[#854B0B]">
              {document.warnings.map((warning, i) => (
                <li key={i}>{warning}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </details>
  );
}
