import { FileText, FileCode, Folder, X } from "lucide-react";
import { SelectedDocument } from "../documentSelection";
import type { PendingUpload } from "../types";
import { GoogleDriveIcon } from "../../connectors/ConnectorIcons";

function docIcon(type: SelectedDocument["type"]) {
  switch (type) {
    case "folder":
      return Folder;
    case "draft":
      return FileCode;
    default:
      return FileText;
  }
}

function fileBadgeLabel(title: string, type: SelectedDocument["type"]): string {
  if (type === "folder") return "Folder";
  if (type === "draft") return "Draft";
  const match = /\.([a-z0-9]{2,5})$/i.exec(title.trim());
  return match ? match[1]!.toUpperCase() : "Document";
}

interface ComposerDocumentCardProps {
  document: SelectedDocument;
  onRemove: () => void;
  /** Mark this upload as a playbook/reference for comparison. */
  isPlaybook?: boolean;
  onTogglePlaybook?: () => void;
  showPlaybookToggle?: boolean;
}

/** ChatGPT-style compact file attachment card inside the Analyze composer. */
export function ComposerDocumentCard({
  document: doc,
  onRemove,
  isPlaybook = false,
  onTogglePlaybook,
  showPlaybookToggle = false,
}: ComposerDocumentCardProps) {
  const Icon = docIcon(doc.type);
  const fromDrive = doc.source === "google-drive";
  const subLabel = isPlaybook ? "Playbook" : fromDrive ? `Google Drive · ${fileBadgeLabel(doc.title, doc.type)}` : fileBadgeLabel(doc.title, doc.type);

  return (
    <div
      className="group relative inline-flex items-center gap-2.5 pl-2 pr-2.5 py-1.5 rounded-[14px] select-none max-w-[240px] transition-colors"
      style={{
        background: isPlaybook ? "#FFFBEB" : "#F8FAFC",
        border: isPlaybook ? "1px solid #FDE68A" : "1px solid #E4E7EC",
      }}
    >
      <span
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]"
        style={{
          background: isPlaybook ? "#FEF3C7" : "#EEF2FF",
          color: isPlaybook ? "#B45309" : "#4F5BD9",
        }}
        aria-hidden="true"
      >
        {fromDrive && !isPlaybook ? <GoogleDriveIcon size={16} /> : <Icon className="h-4 w-4" strokeWidth={1.85} />}
      </span>

      <div className="min-w-0 flex-1 pr-0.5">
        <p
          className="m-0 truncate text-[12.5px] font-medium leading-[1.25] text-[#18181B]"
          title={doc.title}
        >
          {doc.title}
        </p>
        <p
          className="m-0 mt-0.5 truncate text-[10.5px] font-medium leading-none"
          style={{ color: isPlaybook ? "#B45309" : "#71717A" }}
        >
          {subLabel}
        </p>
      </div>

      {showPlaybookToggle && onTogglePlaybook && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onTogglePlaybook();
          }}
          aria-pressed={isPlaybook}
          aria-label={
            isPlaybook
              ? `Unmark ${doc.title} as playbook`
              : `Mark ${doc.title} as playbook/reference`
          }
          className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold cursor-pointer border-none transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#4F5BD9]"
          style={{
            background: isPlaybook ? "#D97706" : "#EEF2FF",
            color: isPlaybook ? "#ffffff" : "#4F5BD9",
          }}
          title="Use as playbook / reference"
        >
          PB
        </button>
      )}

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRemove();
        }}
        aria-label={`Remove ${doc.title}`}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-none bg-transparent text-[#98A2B3] transition-colors hover:bg-[#FEE2E2] hover:text-[#DC2626] cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#4F5BD9]"
      >
        <X className="h-3 w-3" strokeWidth={2.2} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * ChatGPT-style selected skill attachment card inside the Analyze composer,
 * matching the exact geometry of ComposerDocumentCard.
 */
export function ComposerSkillCard({
  label,
  onRemove,
  onClick,
}: {
  label: string;
  onRemove: () => void;
  onClick?: () => void;
}) {
  const isDefault = /\(default\)$/i.test(label);
  const displayName = label
    .replace(/\s*\(default\)$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());

  return (
    <div
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick();
              }
            }
          : undefined
      }
      className={`group relative inline-flex items-center gap-2.5 pl-2 pr-2.5 py-1.5 rounded-[14px] select-none max-w-[240px] transition-colors ${
        onClick ? "cursor-pointer hover:border-[#C7D2FE]" : ""
      }`}
      style={{
        background: "#F5F3FF",
        border: "1px solid #DDD6FE",
      }}
      title={displayName}
    >
      <span
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]"
        style={{ background: "#EEF2FF", color: "#4F5BD9" }}
        aria-hidden="true"
      >
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
          <path d="M10 2.5L16.75 6.25L10 10L3.25 6.25L10 2.5Z" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round" />
          <path d="M3.25 10.25L10 14L16.75 10.25" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M3.25 13.75L10 17.5L16.75 13.75" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>

      <div className="min-w-0 flex-1 pr-0.5">
        <p className="m-0 truncate text-[12.5px] font-medium leading-[1.25] text-[#18181B]">
          {displayName}
        </p>
        <p className="m-0 mt-0.5 truncate text-[10.5px] font-medium leading-none text-[#6D28D9]">
          {isDefault ? "Default skill" : "Skill"}
        </p>
      </div>

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRemove();
        }}
        aria-label={`Remove skill ${displayName}`}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-none bg-transparent text-[#8B5CF6] transition-colors hover:bg-[#FEE2E2] hover:text-[#DC2626] cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#4F5BD9]"
      >
        <X className="h-3 w-3" strokeWidth={2.2} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * In-flight file card shown immediately when a user attaches or drops a document,
 * with a circular loading ring animation in place of the file icon (matching ChatGPT's upload UX).
 */
export function UploadingDocumentCard({ item }: { item: PendingUpload }) {
  const statusText =
    item.status === "processing"
      ? "Ingesting…"
      : item.status === "uploading"
      ? "Uploading…"
      : "Preparing…";

  const pct =
    typeof item.progress === "number" && item.progress > 0 && item.progress < 100
      ? item.progress
      : null;
  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = pct !== null ? circumference * (1 - pct / 100) : circumference * 0.72;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={`${item.file.name}: ${statusText}`}
      className="inline-flex items-center gap-2.5 pl-2 pr-3 py-1.5 rounded-[14px] select-none max-w-[240px]"
      style={{
        background: "#F8FAFC",
        border: "1px solid #E4E7EC",
      }}
    >
      <span
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[#EEF2FF]"
        aria-hidden="true"
      >
        <svg
          className={`h-5 w-5 ${pct === null ? "animate-spin" : ""}`}
          viewBox="0 0 24 24"
          fill="none"
          style={{ animationDuration: "0.9s" }}
        >
          <circle
            cx="12"
            cy="12"
            r={radius}
            stroke="#C7D2FE"
            strokeWidth="2.4"
          />
          <circle
            cx="12"
            cy="12"
            r={radius}
            stroke="#4F5BD9"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 12 12)"
            style={{ transition: "stroke-dashoffset 220ms ease" }}
          />
        </svg>
      </span>

      <div className="min-w-0 flex-1">
        <p
          className="m-0 truncate text-[12.5px] font-medium leading-[1.25] text-[#3F3F46]"
          title={item.file.name}
        >
          {item.file.name}
        </p>
        <p className="m-0 mt-0.5 truncate text-[10.5px] font-medium leading-none text-[#4F5BD9]">
          {statusText}
        </p>
      </div>
    </div>
  );
}
