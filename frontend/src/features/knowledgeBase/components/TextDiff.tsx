import { useMemo } from "react";
import { diffWords } from "diff";

interface TextDiffProps {
  before: string;
  after: string;
}

/** Word-level comparison between the extracted wording and the reviewer's edit. */
export function TextDiff({ before, after }: TextDiffProps) {
  const parts = useMemo(() => diffWords(before, after), [before, after]);
  if (before === after) {
    return <p className="text-[12.5px] text-dark-200">No wording changes from the extracted text.</p>;
  }
  return (
    <p className="whitespace-pre-wrap text-[13.5px] leading-[1.7] text-[#1a1a1a]">
      {parts.map((part, index) => part.added ? (
        <ins key={index} className="rounded bg-[#E7F6EF] px-0.5 text-[#1E6F5C] no-underline">{part.value}</ins>
      ) : part.removed ? (
        <del key={index} className="rounded bg-[#FDECEC] px-0.5 text-[#B54A45]">{part.value}</del>
      ) : (
        <span key={index}>{part.value}</span>
      ))}
    </p>
  );
}
