import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  AlertTriangle,
  ArrowUpRight,
  Ban,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  FileText,
  FileUp,
  FolderUp,
  Info,
  Layers,
  Loader2,
  MoreVertical,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useAppContext } from "../../contexts/AppContext";
import { renderContentText } from "../analyze/utils";
import { ANALYZE_STYLES } from "../analyze/styles/analyzeStyles";
import { useStyleSheet } from "../../shared/styles/ensureStyleSheet";
import {
  approveSkill,
  copySkill,
  deleteSkill,
  extractSkillRules,
  getSkill,
  listSkills,
  SkillApiError,
  uploadSkill,
} from "./api";
import type { SkillDetail, SkillFlag, SkillRulebook, SkillSummary } from "./api";

function formatSkillName(name: string): string {
  return name.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Strip YAML frontmatter (`--- ... ---`) for clean rendered Markdown preview. */
function stripFrontmatter(md: string): string {
  return md.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, "").trim();
}

/**
 * Two-pane Skills Workspace matching CookieCare's indigo/light theme:
 * - Left rail: searchable skill tree with inline file explorer + '+' upload menu (.zip/.md or folder)
 * - Right pane: clean skill header, 'Use in Analyze' CTA, collapsible compatibility notes,
 *   and Rendered Markdown / Raw Source (<>) viewer.
 */
export default function SkillsPage() {
  useStyleSheet("analyze-styles", ANALYZE_STYLES);
  const navigate = useNavigate();
  const { authToken } = useAppContext();
  const token = authToken ?? "";

  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; problems: string[] } | null>(null);
  const [notice, setNotice] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [activeFileIndex, setActiveFileIndex] = useState(0);
  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");

  const [uploadMenuOpen, setUploadMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [accepted, setAccepted] = useState<Set<string>>(() => new Set());
  const [working, setWorking] = useState(false);

  const folderInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadMenuRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    folderInput.current?.setAttribute("webkitdirectory", "");
  }, []);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (uploadMenuRef.current && !uploadMenuRef.current.contains(e.target as Node)) {
        setUploadMenuOpen(false);
      }
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setUploadMenuOpen(false);
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const fail = useCallback((e: unknown) => {
    setError(
      e instanceof SkillApiError
        ? { message: e.message, problems: e.problems }
        : { message: String((e as Error)?.message ?? e), problems: [] }
    );
  }, []);

  const refresh = useCallback(async () => {
    if (!token) return;
    try {
      const list = await listSkills(token);
      setSkills(list);
      setSelectedId((prev) => {
        if (prev && list.some((s) => s.skillId === prev)) return prev;
        const first = list[0]?.skillId ?? null;
        if (first) setExpandedIds((ex) => new Set(ex).add(first));
        return first;
      });
    } catch (e) {
      fail(e);
    } finally {
      setLoading(false);
    }
  }, [token, fail]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Load selected skill detail
  useEffect(() => {
    if (!token || !selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    getSkill(token, selectedId, version)
      .then((d) => {
        if (cancelled) return;
        setDetail(d);
        setAccepted(new Set());
        // Default to SKILL.md if present, otherwise first file
        const skillMdIdx = d.version.files.findIndex((f) => /^SKILL\.md$/i.test(f.path));
        setActiveFileIndex(skillMdIdx >= 0 ? skillMdIdx : 0);
      })
      .catch(fail)
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, selectedId, version, fail]);

  const onUpload = async (list: FileList | null) => {
    if (!list?.length || !token) return;
    setBusy(true);
    setError(null);
    setNotice("");
    setUploadMenuOpen(false);
    try {
      const { version: uploaded, warnings } = await uploadSkill(token, Array.from(list), "personal");
      setNotice(
        `Uploaded "${uploaded.name}" (v${uploaded.version}). Review and approve it to enable in Analyze.${
          warnings.length ? ` ${warnings.join(" ")}` : ""
        }`
      );
      await refresh();
      setSelectedId(uploaded.skillId);
      setVersion(uploaded.version);
      setExpandedIds((prev) => new Set(prev).add(uploaded.skillId));
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
      if (folderInput.current) folderInput.current.value = "";
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const handleSelectSkill = (skillId: string) => {
    if (selectedId === skillId) {
      setExpandedIds((prev) => {
        const next = new Set(prev);
        if (next.has(skillId)) next.delete(skillId);
        else next.add(skillId);
        return next;
      });
      return;
    }
    setSelectedId(skillId);
    setVersion(undefined);
    setMoreMenuOpen(false);
    setExpandedIds((prev) => new Set(prev).add(skillId));
  };

  const filteredSkills = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = !q
      ? skills
      : skills.filter(
          (s) =>
            s.name.toLowerCase().includes(q) ||
            formatSkillName(s.name).toLowerCase().includes(q) ||
            s.description.toLowerCase().includes(q)
        );
    return [...list].sort((a, b) =>
      a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === "personal" ? -1 : 1
    );
  }, [skills, searchQuery]);

  const enabledSkills = filteredSkills.filter((s) => s.activeVersion !== null);
  const draftSkills = filteredSkills.filter((s) => s.activeVersion === null);

  const v = detail?.version ?? null;
  const isDraft = v?.status === "draft";
  const flags = useMemo(() => {
    const all = v?.flags ?? [];
    return {
      blocked: all.filter((f) => f.severity === "blocked"),
      review: all.filter((f) => f.severity === "review"),
      unsupported: all.filter((f) => f.severity === "unsupported"),
    };
  }, [v]);

  const canApprove = Boolean(
    detail?.canManage &&
      isDraft &&
      !flags.blocked.length &&
      flags.review.every((f) => accepted.has(f.id))
  );
  const activeFile = v?.files[activeFileIndex] ?? null;

  const runAction = async (fn: () => Promise<void>) => {
    setWorking(true);
    try {
      await fn();
    } catch (e) {
      fail(e);
    } finally {
      setWorking(false);
    }
  };

  const renderSkillTreeGroup = (title: string, items: SkillSummary[]) => {
    if (items.length === 0) return null;
    return (
      <div className="mb-4">
        <p className="m-0 mb-1.5 px-2.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[#98A2B3]">
          {title}
        </p>
        <ul className="m-0 list-none space-y-0.5 p-0">
          {items.map((skill) => {
            const isSelected = skill.skillId === selectedId;
            const isExpanded = expandedIds.has(skill.skillId);
            const showFiles = isSelected && isExpanded && detail?.version.skillId === skill.skillId;
            return (
              <li key={skill.skillId}>
                <button
                  type="button"
                  onClick={() => handleSelectSkill(skill.skillId)}
                  className={`group flex w-full cursor-pointer items-center gap-2 rounded-xl border-none px-2.5 py-2 text-left transition-colors ${
                    isSelected
                      ? "bg-[#EEF2FF] text-[#3730A3]"
                      : "bg-transparent text-[#344054] hover:bg-[#F5F7FC]"
                  }`}
                >
                  <Layers
                    className={`h-4 w-4 shrink-0 ${
                      isSelected ? "text-[#4F5BD9]" : "text-[#667085] group-hover:text-[#4F5BD9]"
                    }`}
                    strokeWidth={1.75}
                  />
                  <span
                    className={`min-w-0 flex-1 truncate text-[13px] ${
                      isSelected ? "font-semibold" : "font-medium"
                    }`}
                    title={skill.name}
                  >
                    {formatSkillName(skill.name)}
                  </span>
                  {skill.latestStatus === "draft" && (
                    <span className="shrink-0 rounded-full bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-semibold text-[#B45309]">
                      Draft
                    </span>
                  )}
                  <ChevronDown
                    className={`h-3.5 w-3.5 shrink-0 text-[#98A2B3] transition-transform ${
                      isExpanded && isSelected ? "rotate-180 text-[#4F5BD9]" : ""
                    }`}
                  />
                </button>

                {showFiles && detail && (
                  <ul className="m-0 mt-0.5 mb-1.5 ml-4 list-none space-y-0.5 border-l border-[#EAECF0] pl-2.5">
                    {detail.version.files.map((f, idx) => {
                      const isFileActive = idx === activeFileIndex;
                      return (
                        <li key={f.path}>
                          <button
                            type="button"
                            onClick={() => setActiveFileIndex(idx)}
                            className={`flex w-full cursor-pointer items-center gap-1.5 rounded-lg border-none px-2 py-1.5 text-left text-[12px] transition-colors ${
                              isFileActive
                                ? "bg-[#F5F7FC] font-semibold text-[#4F5BD9]"
                                : "bg-transparent text-[#667085] hover:bg-[#F9FAFB] hover:text-[#101828]"
                            }`}
                            title={f.path}
                          >
                            <FileText className="h-3.5 w-3.5 shrink-0 opacity-80" strokeWidth={1.75} />
                            <span className="truncate">{f.path}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-[#F7F8FC] font-sans">
      {/* Hidden file inputs */}
      <input ref={folderInput} type="file" multiple hidden onChange={(e) => void onUpload(e.target.files)} />
      <input
        ref={fileInput}
        type="file"
        accept=".zip,.md,.markdown,.txt,application/zip,application/x-zip-compressed"
        multiple
        hidden
        onChange={(e) => void onUpload(e.target.files)}
      />

      {/* ── Left Rail: Skills Tree ──────────────────────────────────────── */}
      <aside className="flex w-[285px] shrink-0 flex-col border-r border-[#EAECF0] bg-white">
        <div className="flex items-center justify-between gap-2 px-4 pt-5 pb-3">
          <h1 className="m-0 text-[16px] font-semibold tracking-[-0.02em] text-[#101828]">Skills</h1>

          <div ref={uploadMenuRef} className="relative">
            <button
              type="button"
              disabled={busy || !token}
              onClick={() => setUploadMenuOpen((open) => !open)}
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg border border-[#E4E7EC] bg-[#F9FAFB] text-[#344054] transition-colors hover:border-[#C7D2FE] hover:bg-[#EEF2FF] hover:text-[#4F5BD9] disabled:opacity-50"
              aria-haspopup="menu"
              aria-expanded={uploadMenuOpen}
              aria-label="Upload skill"
              title="Upload skill (.zip, .md, or folder)"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin text-[#4F5BD9]" /> : <Plus className="h-4 w-4" strokeWidth={2} />}
            </button>

            {uploadMenuOpen && (
              <div
                className="absolute right-0 top-[calc(100%+6px)] z-50 w-56 rounded-2xl border border-[#EAECF0] bg-white p-1.5 shadow-[0_16px_36px_-4px_rgba(16,24,40,0.14)]"
                role="menu"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setUploadMenuOpen(false);
                    fileInput.current?.click();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl border-none bg-transparent px-2.5 py-2 text-left transition-colors hover:bg-[#F5F7FC]"
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#EEF2FF] text-[#4F5BD9]">
                    <FileUp className="h-3.5 w-3.5" strokeWidth={1.9} />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[12.5px] font-semibold text-[#101828]">Upload .zip or .md</span>
                    <span className="block text-[11px] text-[#667085]">Skill archive or SKILL.md</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setUploadMenuOpen(false);
                    folderInput.current?.click();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl border-none bg-transparent px-2.5 py-2 text-left transition-colors hover:bg-[#F5F7FC]"
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#EEF2FF] text-[#4F5BD9]">
                    <FolderUp className="h-3.5 w-3.5" strokeWidth={1.9} />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[12.5px] font-semibold text-[#101828]">Upload folder</span>
                    <span className="block text-[11px] text-[#667085]">Folder with references</span>
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Search */}
        {skills.length > 0 && (
          <div className="px-3 pb-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#98A2B3]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search skills…"
                className="w-full rounded-xl border border-[#EAECF0] bg-[#F9FAFB] py-1.5 pl-8 pr-7 text-[12.5px] text-[#101828] outline-none transition-colors placeholder:text-[#98A2B3] focus:border-[#C7D2FE] focus:bg-white"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 top-1/2 flex h-4 w-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded border-none bg-transparent text-[#98A2B3] hover:text-[#344054]"
                  aria-label="Clear search"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Tree */}
        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-4 [scrollbar-width:thin]">
          {loading ? (
            <div className="space-y-2 px-2 pt-2">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="h-8 rounded-xl bg-[#F2F4F7] animate-pulse" />
              ))}
            </div>
          ) : skills.length === 0 ? (
            <div className="px-3 py-10 text-center">
              <p className="m-0 text-[12.5px] font-medium text-[#475467]">No skills yet</p>
              <p className="mt-1 text-[11.5px] text-[#98A2B3]">
                Click <strong>+</strong> above to upload a .zip, folder, or SKILL.md.
              </p>
            </div>
          ) : filteredSkills.length === 0 ? (
            <p className="px-3 py-8 text-center text-[12.5px] text-[#98A2B3]">No matching skills.</p>
          ) : (
            <>
              {renderSkillTreeGroup("Enabled", enabledSkills)}
              {renderSkillTreeGroup("Drafts", draftSkills)}
            </>
          )}
        </div>
      </aside>

      {/* ── Right Main Workspace ────────────────────────────────────────── */}
      <main className="min-w-0 flex-1 overflow-y-auto [scrollbar-width:thin]">
        <div className="mx-auto max-w-4xl px-8 py-7">
          {notice && (
            <Banner tone="info" onClose={() => setNotice("")}>
              {notice}
            </Banner>
          )}
          {error && (
            <Banner tone="error" onClose={() => setError(null)}>
              <p className="m-0 font-medium">{error.message}</p>
              {error.problems.length > 0 && (
                <ul className="mb-0 mt-1 list-disc pl-5">
                  {error.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              )}
            </Banner>
          )}

          {!selectedId && !loading && (
            <div className="mt-16 flex flex-col items-center rounded-2xl border border-dashed border-[#D0D5DD] bg-white px-8 py-14 text-center">
              <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#EEF2FF] text-[#4F5BD9]">
                <Layers className="h-6 w-6" strokeWidth={1.75} />
              </div>
              <h2 className="m-0 text-[17px] font-semibold text-[#101828]">Add your first legal skill</h2>
              <p className="mt-1.5 max-w-md text-[13px] text-[#667085]">
                Upload a <code>.zip</code> skill archive, folder, or <code>SKILL.md</code> to standardize how LORA
                reviews contracts, drafts redlines, and formats deliverables.
              </p>
              <div className="mt-5 flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={busy || !token}
                  onClick={() => fileInput.current?.click()}
                  className="primary-gradient inline-flex cursor-pointer items-center gap-2 rounded-xl border-none px-4 py-2 text-[13px] font-semibold text-white shadow-xs transition-opacity hover:opacity-90"
                >
                  <FileUp className="h-4 w-4" />
                  <span>Upload .zip / .md</span>
                </button>
                <button
                  type="button"
                  disabled={busy || !token}
                  onClick={() => folderInput.current?.click()}
                  className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-[#E4E7EC] bg-white px-4 py-2 text-[13px] font-medium text-[#344054] transition-colors hover:bg-[#F9FAFB]"
                >
                  <FolderUp className="h-4 w-4" />
                  <span>Upload folder</span>
                </button>
              </div>
            </div>
          )}

          {selectedId && loadingDetail && !detail && (
            <div className="space-y-4 pt-4">
              <div className="h-8 w-64 rounded-lg bg-[#EAECF0] animate-pulse" />
              <div className="h-4 w-96 rounded-lg bg-[#EAECF0] animate-pulse" />
              <div className="mt-6 h-80 rounded-2xl bg-white border border-[#EAECF0] animate-pulse" />
            </div>
          )}

          {detail && v && (
            <div className="space-y-5">
              {/* Top Skill Header */}
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-0 items-start gap-3.5">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#EEF2FF] text-[#4F5BD9]">
                    <Layers className="h-5 w-5" strokeWidth={1.8} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <h2 className="m-0 text-[21px] font-semibold leading-tight tracking-[-0.025em] text-[#101828]">
                        {formatSkillName(v.name)}
                      </h2>
                      <span
                        className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                          isDraft
                            ? "bg-[#FEF3C7] text-[#B45309]"
                            : "bg-[#ECFDF3] text-[#027A48]"
                        }`}
                      >
                        {isDraft ? `Draft · v${v.version}` : `Enabled · v${v.version}`}
                      </span>
                    </div>
                    <p className="m-0 mt-0.5 font-mono text-[12px] text-[#98A2B3]">/{v.name}</p>
                  </div>
                </div>

                {/* Primary & overflow actions */}
                <div className="flex shrink-0 items-center gap-2">
                  {detail.canManage && isDraft ? (
                    <button
                      type="button"
                      disabled={!canApprove || working}
                      onClick={() =>
                        void runAction(async () => {
                          await approveSkill(token, v.skillId, v.version, [...accepted]);
                          setNotice(`"${v.name}" v${v.version} is now enabled and ready to use in Analyze.`);
                          await refresh();
                          setDetail(await getSkill(token, v.skillId, v.version));
                        })
                      }
                      className="primary-gradient inline-flex cursor-pointer items-center gap-1.5 rounded-full border-none px-4 py-2 text-[13px] font-semibold text-white shadow-xs transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {working ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      )}
                      <span>Approve &amp; Enable</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => navigate("/analyze")}
                      className="primary-gradient inline-flex cursor-pointer items-center gap-1.5 rounded-full border-none px-4 py-2 text-[13px] font-semibold text-white shadow-xs transition-opacity hover:opacity-90"
                    >
                      <span>Use in Analyze</span>
                      <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={2.2} />
                    </button>
                  )}

                  {detail.versions.length > 1 && (
                    <select
                      value={v.version}
                      onChange={(e) => setVersion(Number(e.target.value))}
                      aria-label="Skill version"
                      className="h-9 cursor-pointer rounded-full border border-[#E4E7EC] bg-white px-3 text-[12px] font-medium text-[#344054] outline-none hover:border-[#D0D5DD]"
                    >
                      {[...detail.versions].reverse().map((x) => (
                        <option key={x.version} value={x.version}>
                          v{x.version} ({x.status})
                        </option>
                      ))}
                    </select>
                  )}

                  {/* Overflow menu */}
                  <div ref={moreMenuRef} className="relative">
                    <button
                      type="button"
                      onClick={() => setMoreMenuOpen((open) => !open)}
                      className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-[#E4E7EC] bg-white text-[#667085] transition-colors hover:bg-[#F9FAFB] hover:text-[#101828]"
                      aria-haspopup="menu"
                      aria-expanded={moreMenuOpen}
                      aria-label="More skill actions"
                    >
                      <MoreVertical className="h-4 w-4" />
                    </button>

                    {moreMenuOpen && (
                      <div
                        className="absolute right-0 top-[calc(100%+6px)] z-50 w-52 rounded-2xl border border-[#EAECF0] bg-white p-1.5 shadow-[0_16px_36px_-4px_rgba(16,24,40,0.14)]"
                        role="menu"
                      >
                        {detail.canManage && isDraft && (
                          <button
                            type="button"
                            role="menuitem"
                            disabled={working}
                            onClick={() => {
                              setMoreMenuOpen(false);
                              void runAction(async () => {
                                if (
                                  !window.confirm(
                                    "Reading the skill's rules uses one AI call (a few cents for a typical skill). Continue?"
                                  )
                                )
                                  return;
                                await extractSkillRules(token, v.skillId, v.version);
                                setDetail(await getSkill(token, v.skillId, v.version));
                                setNotice(`Extracted rules for "${v.name}".`);
                              });
                            }}
                            className="flex w-full cursor-pointer items-center gap-2 rounded-xl border-none bg-transparent px-2.5 py-2 text-left text-[12.5px] font-medium text-[#344054] hover:bg-[#F5F7FC]"
                          >
                            <BookOpen className="h-3.5 w-3.5 text-[#4F5BD9]" />
                            <span>{v.rulebook ? "Re-read skill rules" : "Extract skill rules"}</span>
                          </button>
                        )}
                        {v.scope === "default" && (
                          <button
                            type="button"
                            role="menuitem"
                            disabled={working}
                            onClick={() => {
                              setMoreMenuOpen(false);
                              void runAction(async () => {
                                const copy = await copySkill(token, v.skillId);
                                setNotice(`Copied "${copy.name}" to your skills as a draft.`);
                                await refresh();
                                setSelectedId(copy.skillId);
                                setVersion(copy.version);
                              });
                            }}
                            className="flex w-full cursor-pointer items-center gap-2 rounded-xl border-none bg-transparent px-2.5 py-2 text-left text-[12.5px] font-medium text-[#344054] hover:bg-[#F5F7FC]"
                          >
                            <Copy className="h-3.5 w-3.5 text-[#667085]" />
                            <span>Copy to my skills</span>
                          </button>
                        )}
                        {detail.canManage && (
                          <button
                            type="button"
                            role="menuitem"
                            disabled={working}
                            onClick={() => {
                              setMoreMenuOpen(false);
                              if (
                                !window.confirm(
                                  `Delete "${v.name}"? Past analyses that used it will keep their records.`
                                )
                              )
                                return;
                              void runAction(async () => {
                                await deleteSkill(token, v.skillId);
                                setSelectedId(null);
                                setDetail(null);
                                await refresh();
                              });
                            }}
                            className="flex w-full cursor-pointer items-center gap-2 rounded-xl border-none bg-transparent px-2.5 py-2 text-left text-[12.5px] font-medium text-[#B42318] hover:bg-[#FEF2F2]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span>Delete skill</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Description + compact metadata */}
              <div className="space-y-2.5">
                {v.description && (
                  <p className="m-0 text-[14px] leading-relaxed text-[#475467]">{v.description}</p>
                )}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-[#667085]">
                  <span>
                    <span className="text-[#98A2B3]">Source:</span>{" "}
                    <strong className="font-medium text-[#344054]">
                      {v.scope === "default" ? "Built-in default" : "Personal"}
                    </strong>
                  </span>
                  <span>
                    <span className="text-[#98A2B3]">Package:</span>{" "}
                    <strong className="font-medium text-[#344054]">
                      {v.files.length} {v.files.length === 1 ? "file" : "files"} · {Math.max(1, Math.round(v.size / 1000))}k chars
                    </strong>
                  </span>
                  {v.uses.length > 0 && (
                    <span>
                      <span className="text-[#98A2B3]">Uses:</span>{" "}
                      <strong className="font-medium text-[#344054]">
                        {v.uses.map((u) => (u.version ? `${u.name} v${u.version}` : u.name)).join(", ")}
                      </strong>
                    </span>
                  )}
                </div>
              </div>

              {/* Actionable review / blocked flags (always visible when present) */}
              {flags.blocked.length > 0 && (
                <FlagCard
                  tone="red"
                  icon={<Ban className="h-4 w-4 text-[#B42318]" />}
                  title="Cannot be approved"
                  note="These instructions conflict with LORA's verification rules. Edit them and upload a new version."
                  flags={flags.blocked}
                />
              )}

              {flags.review.length > 0 && (
                <FlagCard
                  tone="amber"
                  icon={<AlertTriangle className="h-4 w-4 text-[#B45309]" />}
                  title="Confirm before enabling"
                  note="Check each item to confirm you want this skill to run with it."
                  flags={flags.review}
                  accepted={isDraft && detail.canManage ? accepted : undefined}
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

              {/* Compact collapsible compatibility notes (replaces giant 'Steps LORA does not run' wall) */}
              {flags.unsupported.length > 0 && <CompatibilityNotes flags={flags.unsupported} />}

              {/* Extracted Rulebook (collapsible if present) */}
              {v.rulebook && <RulebookDisclosure rulebook={v.rulebook} />}

              {/* ── Document Content Card (Rendered / Raw Toggle) ─────────── */}
              <div className="overflow-hidden rounded-2xl border border-[#EAECF0] bg-white shadow-[0_1px_2px_rgba(16,24,40,0.04)]">
                {/* Card Toolbar */}
                <div className="flex items-center justify-between gap-3 border-b border-[#F2F4F7] bg-[#FAFAFC] px-4 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <FileText className="h-4 w-4 shrink-0 text-[#4F5BD9]" strokeWidth={1.8} />
                    <span className="truncate font-mono text-[12.5px] font-medium text-[#344054]">
                      {activeFile?.path ?? "SKILL.md"}
                    </span>
                  </div>

                  {/* Rendered / Raw segmented toggle */}
                  <div
                    className="inline-flex items-center rounded-lg border border-[#E4E7EC] bg-white p-0.5"
                    role="tablist"
                    aria-label="View format"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === "rendered"}
                      onClick={() => setViewMode("rendered")}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md border-none px-2 py-1 text-[11.5px] font-medium transition-colors ${
                        viewMode === "rendered"
                          ? "bg-[#EEF2FF] text-[#4F5BD9]"
                          : "bg-transparent text-[#667085] hover:text-[#101828]"
                      }`}
                      title="Formatted view"
                    >
                      <BookOpen className="h-3.5 w-3.5" />
                      <span>Preview</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === "raw"}
                      onClick={() => setViewMode("raw")}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md border-none px-2 py-1 text-[11.5px] font-medium transition-colors ${
                        viewMode === "raw"
                          ? "bg-[#EEF2FF] text-[#4F5BD9]"
                          : "bg-transparent text-[#667085] hover:text-[#101828]"
                      }`}
                      title="Raw Markdown source"
                    >
                      <Code2 className="h-3.5 w-3.5" />
                      <span>Raw</span>
                    </button>
                  </div>
                </div>

                {/* Content body */}
                <div className="px-7 py-6">
                  {activeFile?.role === "unsupported" ? (
                    <p className="m-0 text-[13px] text-[#667085]">
                      This file is stored with the skill package but is not read or executed by LORA.
                    </p>
                  ) : viewMode === "rendered" ? (
                    <div className="analyze-report-prose max-w-none">
                      {renderContentText(stripFrontmatter(activeFile?.content ?? ""))}
                    </div>
                  ) : (
                    <pre className="m-0 overflow-x-auto whitespace-pre-wrap font-mono text-[12px] leading-[1.65] text-[#344054]">
                      {activeFile?.content ?? ""}
                    </pre>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

/* ── Compact Sub-components ─────────────────────────────────────────────── */

function CompatibilityNotes({ flags }: { flags: SkillFlag[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-[#EAECF0] bg-white">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 border-none bg-transparent px-3.5 py-2.5 text-left"
      >
        <span className="flex items-center gap-2 text-[12.5px] font-medium text-[#475467]">
          <Info className="h-3.5 w-3.5 shrink-0 text-[#4F5BD9]" />
          <span>
            {flags.length} compatibility {flags.length === 1 ? "note" : "notes"}
          </span>
          <span className="hidden text-[11.5px] font-normal text-[#98A2B3] sm:inline">
            · External scripts or drives are handled by LORA&apos;s built-in tools
          </span>
        </span>
        <ChevronRight
          className={`h-3.5 w-3.5 shrink-0 text-[#98A2B3] transition-transform ${open ? "rotate-90" : ""}`}
        />
      </button>
      {open && (
        <ul className="m-0 list-none space-y-2 border-t border-[#F2F4F7] px-4 py-3">
          {flags.map((f) => (
            <li key={f.id} className="text-[12px] leading-snug">
              <p className="m-0 text-[#344054]">
                <span className="mr-1.5 font-mono text-[11px] text-[#667085]">
                  {f.file}
                  {f.line ? `:${f.line}` : ""}
                </span>
                “{f.excerpt}”
              </p>
              <p className="m-0 mt-0.5 text-[#667085]">{f.reason}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RulebookDisclosure({ rulebook }: { rulebook: SkillRulebook }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-[#EAECF0] bg-white">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 border-none bg-transparent px-3.5 py-2.5 text-left"
      >
        <span className="flex items-center gap-2 text-[12.5px] font-medium text-[#344054]">
          <BookOpen className="h-3.5 w-3.5 shrink-0 text-[#4F5BD9]" />
          <span>
            {rulebook.positions} extracted {rulebook.positions === 1 ? "rule" : "rules"}
          </span>
          <span className="text-[11.5px] font-normal text-[#98A2B3]">
            · Used when no separate playbook is uploaded
          </span>
        </span>
        <ChevronRight
          className={`h-3.5 w-3.5 shrink-0 text-[#98A2B3] transition-transform ${open ? "rotate-90" : ""}`}
        />
      </button>
      {open && (
        <ul className="m-0 max-h-72 list-none space-y-2.5 overflow-y-auto border-t border-[#F2F4F7] px-4 py-3">
          {rulebook.extraction.positions.map((p) => (
            <li key={p.topic} className="text-[12px]">
              <p className="m-0 font-semibold text-[#101828]">{p.topic}</p>
              <p className="m-0 mt-0.5 text-[#027A48]">Preferred: {p.preferred}</p>
              {p.fallback && <p className="m-0 text-[#B45309]">Fallback: {p.fallback}</p>}
              {p.unacceptable && <p className="m-0 text-[#B42318]">Unacceptable: {p.unacceptable}</p>}
            </li>
          ))}
          {rulebook.rejected.map((r) => (
            <li key={`x-${r.topic}`} className="text-[12px] text-[#98A2B3]">
              Not used: {r.topic} ({r.reason})
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FlagCard({
  tone,
  icon,
  title,
  note,
  flags,
  accepted,
  onToggle,
}: {
  tone: "red" | "amber";
  icon: React.ReactNode;
  title: string;
  note: string;
  flags: SkillFlag[];
  accepted?: Set<string>;
  onToggle?: (id: string) => void;
}) {
  const border = tone === "red" ? "border-[#FECACA] bg-[#FEF2F2]/60" : "border-[#FDE68A] bg-[#FFFBEB]/70";
  return (
    <div className={`rounded-xl border p-4 ${border}`}>
      <p className="m-0 flex items-center gap-2 text-[13px] font-semibold text-[#101828]">
        {icon}
        {title}
      </p>
      <p className="m-0 mt-0.5 text-[12px] text-[#667085]">{note}</p>
      <ul className="m-0 mt-3 list-none space-y-2 p-0">
        {flags.map((f) => (
          <li key={f.id} className="flex items-start gap-2 text-[12px]">
            {accepted && onToggle && (
              <input
                type="checkbox"
                className="mt-0.5 accent-[#4F5BD9]"
                checked={accepted.has(f.id)}
                onChange={() => onToggle(f.id)}
              />
            )}
            <div>
              <p className="m-0 text-[#1F2937]">
                <span className="mr-1.5 font-mono text-[11px] text-[#667085]">
                  {f.file}
                  {f.line ? `:${f.line}` : ""}
                </span>
                “{f.excerpt}”
              </p>
              <p className="m-0 mt-0.5 text-[#667085]">{f.reason}</p>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Banner({
  tone,
  onClose,
  children,
}: {
  tone: "info" | "error";
  onClose: () => void;
  children: React.ReactNode;
}) {
  const style =
    tone === "error"
      ? "border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]"
      : "border-[#C7D2FE] bg-[#EEF2FF] text-[#3730A3]";
  return (
    <div className={`mb-5 flex items-start gap-3 rounded-xl border px-4 py-3 text-[12.5px] ${style}`}>
      <div className="flex-1">{children}</div>
      <button
        type="button"
        onClick={onClose}
        className="cursor-pointer border-none bg-transparent p-0 text-current opacity-70 hover:opacity-100"
        aria-label="Dismiss"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
