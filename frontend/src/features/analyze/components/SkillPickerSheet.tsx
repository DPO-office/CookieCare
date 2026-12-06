import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  Ban,
  Check,
  FileUp,
  FolderUp,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { useAppContext } from "../../../contexts/AppContext";
import {
  approveSkill,
  getSkill,
  SkillApiError,
  uploadSkill,
} from "../../skills/api";
import type { SkillDetail, SkillFlag, SkillSummary } from "../../skills/api";
import { ANALYZE_STYLES } from "../styles/analyzeStyles";
import { useStyleSheet } from "../../../shared/styles/ensureStyleSheet";
import { LibraryModalOverlay } from "./LibraryModalColumns";

interface SkillPickerSheetProps {
  skills: SkillSummary[];
  selectedSkillId: string;
  onSelectSkill: (skillId: string) => void;
  onRefreshSkills: () => Promise<void>;
  onClose: () => void;
}

function formatSkillName(name: string): string {
  return name.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function SkillPickerSheet({
  skills,
  selectedSkillId,
  onSelectSkill,
  onRefreshSkills,
  onClose,
}: SkillPickerSheetProps) {
  useStyleSheet("analyze-styles", ANALYZE_STYLES);
  const { authToken } = useAppContext();
  const token = authToken ?? "";

  const [searchQuery, setSearchQuery] = useState("");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<{ message: string; problems: string[] } | null>(null);
  const [reviewSkillId, setReviewSkillId] = useState<string | null>(null);

  const folderInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    folderInput.current?.setAttribute("webkitdirectory", "");
  }, []);

  const fail = (e: unknown) =>
    setError(
      e instanceof SkillApiError
        ? { message: e.message, problems: e.problems }
        : { message: String((e as Error)?.message ?? e), problems: [] }
    );

  const handleUpload = async (list: FileList | null) => {
    if (!list?.length || !token) return;
    setUploading(true);
    setError(null);
    try {
      const { version } = await uploadSkill(token, Array.from(list), "personal");
      const needsReview = version.flags.some(
        (f) => f.severity === "blocked" || f.severity === "review"
      );
      if (!needsReview) {
        // Clean skill: approve and select automatically in one seamless step.
        await approveSkill(token, version.skillId, version.version, []);
        await onRefreshSkills();
        onSelectSkill(version.skillId);
        setReviewSkillId(null);
      } else {
        await onRefreshSkills();
        setReviewSkillId(version.skillId);
      }
    } catch (e) {
      fail(e);
    } finally {
      setUploading(false);
      if (folderInput.current) folderInput.current.value = "";
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const filtered = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    const list = !q
      ? skills
      : skills.filter(
          (s) =>
            s.name.toLowerCase().includes(q) ||
            s.description.toLowerCase().includes(q)
        );
    return [...list].sort((a, b) =>
      a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === "personal" ? -1 : 1
    );
  }, [skills, searchQuery]);

  const approved = filtered.filter((s) => s.activeVersion !== null);
  const drafts = filtered.filter((s) => s.latestStatus === "draft");

  return (
    <LibraryModalOverlay label="Skills" onClose={onClose} placement="right">
      <div
        className="flex h-full w-full max-w-[400px] flex-col overflow-hidden rounded-[22px] bg-white font-sans"
        style={{
          boxShadow:
            "0 1px 2px rgba(16,24,40,0.04), 0 0 0 1px rgba(16,24,40,0.06), 0 24px 48px rgba(16,24,40,0.12)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Minimal header */}
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-5 pb-3">
          <div>
            <h2 className="m-0 text-[16px] font-semibold tracking-[-0.02em] text-[#111827]">
              Skills
            </h2>
            <p className="mb-0 mt-0.5 text-[12.5px] text-[#71717A]">
              Choose a skill to guide this analysis.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border-none bg-transparent text-[#98A2B3] transition-colors hover:bg-[#F4F4F5] hover:text-[#18181B]"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Minimal inline upload bar */}
        <div className="shrink-0 px-5 pb-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={uploading || !token}
              onClick={() => folderInput.current?.click()}
              className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2 text-[12.5px] font-medium text-[#18181B] transition-colors hover:border-[#D0D5DD] hover:bg-[#F4F4F5] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {uploading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#4F5BD9]" />
              ) : (
                <FolderUp className="h-3.5 w-3.5 text-[#52525B]" strokeWidth={1.8} />
              )}
              <span>{uploading ? "Adding…" : "Upload folder"}</span>
            </button>
            <button
              type="button"
              disabled={uploading || !token}
              onClick={() => fileInput.current?.click()}
              className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2 text-[12.5px] font-medium text-[#18181B] transition-colors hover:border-[#D0D5DD] hover:bg-[#F4F4F5] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FileUp className="h-3.5 w-3.5 text-[#52525B]" strokeWidth={1.8} />
              <span>Upload .zip / .md</span>
            </button>
          </div>

          <input
            ref={folderInput}
            type="file"
            multiple
            hidden
            onChange={(e) => void handleUpload(e.target.files)}
          />
          <input
            ref={fileInput}
            type="file"
            accept=".zip,.md,.markdown,.txt,application/zip,application/x-zip-compressed"
            multiple
            hidden
            onChange={(e) => void handleUpload(e.target.files)}
          />

          {error && (
            <div className="mt-2.5 flex items-start justify-between gap-2 rounded-xl bg-[#FEF2F2] px-3 py-2 text-[12px] text-[#991B1B]">
              <div className="min-w-0">
                <p className="m-0 font-medium">{error.message}</p>
                {error.problems.length > 0 && (
                  <ul className="mb-0 mt-1 list-disc pl-4 text-[11.5px]">
                    {error.problems.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                )}
              </div>
              <button
                type="button"
                onClick={() => setError(null)}
                className="shrink-0 cursor-pointer border-none bg-transparent p-0 text-[#991B1B] opacity-70 hover:opacity-100"
                aria-label="Dismiss error"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Search only when list grows */}
        {skills.length > 5 && (
          <div className="shrink-0 px-5 pb-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#98A2B3]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search skills…"
                className="w-full rounded-xl border border-[#EAECF0] bg-[#FAFAFB] py-1.5 pl-8 pr-3 text-[12.5px] text-[#18181B] outline-none placeholder:text-[#98A2B3] focus:border-[#D0D5DD] focus:bg-white"
              />
            </div>
          </div>
        )}

        {/* Skills list */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          {/* Pending review items (only shown if a draft needs confirmation) */}
          {drafts.length > 0 && (
            <div className="mb-3 px-2 space-y-1.5">
              <p className="m-0 px-1 text-[11px] font-medium text-[#B45309]">
                Needs confirmation
              </p>
              {drafts.map((skill) => {
                const open = reviewSkillId === skill.skillId;
                return (
                  <div
                    key={`draft-${skill.skillId}`}
                    className="overflow-hidden rounded-xl border border-[#FDE68A] bg-[#FFFBEB]/60"
                  >
                    <button
                      type="button"
                      onClick={() => setReviewSkillId(open ? null : skill.skillId)}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 border-none bg-transparent px-3 py-2.5 text-left"
                    >
                      <span className="truncate text-[13px] font-medium text-[#18181B]">
                        {formatSkillName(skill.name)}
                      </span>
                      <span className="shrink-0 text-[11px] font-medium text-[#B45309]">
                        {open ? "Hide" : "Review"}
                      </span>
                    </button>
                    {open && token && (
                      <InlineSkillConfirm
                        token={token}
                        skillId={skill.skillId}
                        onApproved={async (approvedSkillId) => {
                          await onRefreshSkills();
                          onSelectSkill(approvedSkillId);
                          setReviewSkillId(null);
                        }}
                        onError={fail}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="space-y-0.5">
            {/* Standard / No skill option */}
            <button
              type="button"
              onClick={() => {
                onSelectSkill("");
                onClose();
              }}
              className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl border-none px-3 py-2.5 text-left transition-colors ${
                selectedSkillId === ""
                  ? "bg-[#EEF2FF]/75 text-[#18181B]"
                  : "bg-transparent text-[#3F3F46] hover:bg-[#F7F8FA]"
              }`}
            >
              <div className="min-w-0">
                <p className="m-0 text-[13px] font-medium text-[#18181B]">
                  None
                </p>
                <p className="mb-0 mt-0.5 text-[12px] text-[#71717A]">
                  Standard LORA analysis
                </p>
              </div>
              {selectedSkillId === "" && (
                <Check className="h-4 w-4 shrink-0 text-[#4F5BD9]" strokeWidth={2.2} />
              )}
            </button>

            {approved.map((skill) => {
              const isSelected = selectedSkillId === skill.skillId;
              return (
                <button
                  key={skill.skillId}
                  type="button"
                  onClick={() => {
                    onSelectSkill(skill.skillId);
                    onClose();
                  }}
                  className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl border-none px-3 py-2.5 text-left transition-colors ${
                    isSelected
                      ? "bg-[#EEF2FF]/75 text-[#18181B]"
                      : "bg-transparent text-[#3F3F46] hover:bg-[#F7F8FA]"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="truncate text-[13px] font-medium text-[#18181B]"
                        title={skill.name}
                      >
                        {formatSkillName(skill.name)}
                      </span>
                      {skill.scope === "default" && (
                        <span className="shrink-0 text-[10.5px] text-[#98A2B3]">
                          · Default
                        </span>
                      )}
                    </div>
                    {skill.description && (
                      <p className="mb-0 mt-0.5 line-clamp-2 text-[12px] leading-snug text-[#71717A]">
                        {skill.description}
                      </p>
                    )}
                  </div>
                  {isSelected && (
                    <Check className="h-4 w-4 shrink-0 text-[#4F5BD9]" strokeWidth={2.2} />
                  )}
                </button>
              );
            })}

            {approved.length === 0 && drafts.length === 0 && (
              <p className="m-0 px-3 py-8 text-center text-[12.5px] text-[#98A2B3]">
                {searchQuery
                  ? "No matching skills."
                  : "Upload a .zip, skill folder, or SKILL.md above to add one."}
              </p>
            )}
          </div>
        </div>

        {/* Minimal footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-[#F2F4F7] px-5 py-3">
          <Link
            to="/skills"
            onClick={onClose}
            className="text-[12px] font-medium text-[#71717A] no-underline transition-colors hover:text-[#18181B]"
          >
            Manage skills
          </Link>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg border-none bg-transparent px-2.5 py-1 text-[12.5px] font-medium text-[#4F5BD9] transition-colors hover:bg-[#EEF2FF]"
          >
            Close
          </button>
        </div>
      </div>
    </LibraryModalOverlay>
  );
}

function InlineSkillConfirm({
  token,
  skillId,
  onApproved,
  onError,
}: {
  token: string;
  skillId: string;
  onApproved: (skillId: string) => Promise<void>;
  onError: (e: unknown) => void;
}) {
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [accepted, setAccepted] = useState<Set<string>>(new Set());
  const [working, setWorking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getSkill(token, skillId)
      .then((d) => {
        if (!cancelled) {
          setDetail(d);
          setAccepted(new Set());
        }
      })
      .catch(onError);
    return () => {
      cancelled = true;
    };
  }, [token, skillId]); // eslint-disable-line react-hooks/exhaustive-deps

  const flags = useMemo(() => {
    const all = detail?.version.flags ?? [];
    return {
      blocked: all.filter((f) => f.severity === "blocked"),
      review: all.filter((f) => f.severity === "review"),
    };
  }, [detail]);

  if (!detail) {
    return (
      <div className="border-t border-[#FDE68A] bg-white px-3 py-2.5 text-[12px] text-[#71717A]">
        Loading…
      </div>
    );
  }

  const v = detail.version;
  const canApprove =
    detail.canManage &&
    v.status === "draft" &&
    !flags.blocked.length &&
    flags.review.every((f) => accepted.has(f.id));

  return (
    <div className="space-y-2.5 border-t border-[#FDE68A] bg-white px-3 py-2.5 text-[12px]">
      {flags.blocked.length > 0 && (
        <FlagList
          icon={<Ban className="h-3.5 w-3.5 text-[#B91C1C]" />}
          title="Cannot be approved"
          flags={flags.blocked}
        />
      )}
      {flags.review.length > 0 && (
        <FlagList
          icon={<AlertTriangle className="h-3.5 w-3.5 text-[#B45309]" />}
          title="Confirm to enable"
          flags={flags.review}
          accepted={accepted}
          onToggle={(id) =>
            setAccepted((prev) => {
              const next = new Set(prev);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            })
          }
        />
      )}
      {detail.canManage && !flags.blocked.length && (
        <div className="flex justify-end">
          <button
            type="button"
            disabled={!canApprove || working}
            onClick={async () => {
              setWorking(true);
              try {
                await approveSkill(token, skillId, v.version, [...accepted]);
                await onApproved(skillId);
              } catch (e) {
                onError(e);
              } finally {
                setWorking(false);
              }
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border-none bg-[#111827] px-3 py-1.5 text-[12px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            {working && <Loader2 className="h-3 w-3 animate-spin" />}
            Enable skill
          </button>
        </div>
      )}
    </div>
  );
}

function FlagList({
  icon,
  title,
  flags,
  accepted,
  onToggle,
}: {
  icon: React.ReactNode;
  title: string;
  flags: SkillFlag[];
  accepted?: Set<string>;
  onToggle?: (id: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[#18181B]">
        {icon}
        <span>{title}</span>
      </div>
      <ul className="m-0 list-none space-y-1 p-0">
        {flags.map((f) => (
          <li key={f.id} className="flex items-start gap-2 text-[11.5px] text-[#52525B]">
            {accepted && onToggle && (
              <input
                type="checkbox"
                className="mt-0.5"
                checked={accepted.has(f.id)}
                onChange={() => onToggle(f.id)}
              />
            )}
            <span>{f.reason}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
