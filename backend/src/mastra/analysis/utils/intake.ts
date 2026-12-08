import type { AnalysisDocument } from "../schemas/document.js";
import { pageAt } from "./segment.js";

const ATTACHMENT = /^(?:annex|appendix|attachment|exhibit|schedule)s?\s+[\w.-]+$/i;

export type IntakeInput = Pick<AnalysisDocument, "id" | "name" | "pageBreaks" | "profile" | "references" | "links" | "warnings" | "fetched" | "derivedFrom">;

/** Session metadata for the intake card. Full document text is loaded only when a reader opens a source. */
export function analysisIntake(documents: IntakeInput[]) {
  return documents.filter(d => !d.fetched && !d.derivedFrom).map(d => {
    const profile = d.profile;
    const pages = d.pageBreaks ?? [];
    const missing = new Map<string, { name: string; page: number | null }>();
    for (const ref of d.references ?? []) {
      if (ref.external || ref.targetSectionId || !ATTACHMENT.test(ref.mention)) continue;
      const key = ref.mention.toLowerCase();
      if (!missing.has(key)) {
        missing.set(key, { name: ref.mention, page: pageAt(pages, ref.start) });
      }
    }
    return {
      docId: d.id, name: d.name, pages: pages.length || null,
      documentType: profile?.documentType ?? null, isPlaybook: profile?.isPlaybook ?? false,
      parties: (profile?.parties ?? []).filter(p => p.quote).map(p => ({ name: p.name, roles: p.roles })),
      governingLaw: profile?.governingLawQuote ? profile.governingLaw : null,
      governingLawQuote: profile?.governingLawQuote?.text ?? null,
      jurisdiction: profile?.jurisdiction ?? null,
      flows: (profile?.flows ?? []).map(item => ({ description: item.description, quote: item.quote.text })),
      termAndExit: (profile?.termAndExit ?? []).map(item => ({ description: item.description, quote: item.quote.text })),
      laws: [...new Set((profile?.regimeSignals ?? []).map(signal => signal.quote.text))],
      references: (profile?.externalReferences ?? []).map(r => r.mention),
      links: (d.links ?? []).map(link => ({ url: link.url, label: link.anchorText })),
      missing: [...missing.values()], warnings: d.warnings ?? [],
    };
  });
}
