import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Ban, CheckCircle2, Copy, FileText, FolderUp, Info, Loader2, Trash2, Upload, X } from "lucide-react";
import { useAppContext } from "../../contexts/AppContext";
import { approveSkill, copySkill, deleteSkill, extractSkillRules, getSkill, listSkills, SkillApiError, uploadSkill } from "./api";
import type { SkillDetail, SkillFlag, SkillRulebook, SkillScope, SkillSummary } from "./api";

/**
 * Skills: upload a SKILL.md package (a folder with references), review what it asks for, approve it, then pick it in
 * Analyze. Personal skills are the user's own; default skills are shipped for everyone (admins manage them) and can be
 * copied into the user's own space.
 */
export default function SkillsPage() {
  const { authToken, currentUser } = useAppContext();
  const token = authToken ?? "";
  const isAdmin = currentUser?.role === "ADMIN";
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; problems: string[] } | null>(null);
  const [notice, setNotice] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [uploadScope, setUploadScope] = useState<SkillScope>("personal");
  const folderInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    if (!token) return;
    try { setSkills(await listSkills(token)); }
    catch (e) { setError({ message: (e as Error).message, problems: [] }); }
    finally { setLoading(false); }
  }, [token]);
  useEffect(() => { void refresh(); }, [refresh]);

  // Folder picking needs the non-standard webkitdirectory attribute.
  useEffect(() => { folderInput.current?.setAttribute("webkitdirectory", ""); }, []);

  const fail = (e: unknown) => setError(e instanceof SkillApiError ? { message: e.message, problems: e.problems } : { message: String((e as Error)?.message ?? e), problems: [] });

  const onUpload = async (list: FileList | null) => {
    if (!list?.length) return;
    setBusy(true); setError(null); setNotice("");
    try {
      const { version, warnings } = await uploadSkill(token, Array.from(list), uploadScope);
      setNotice(`Uploaded "${version.name}" as version ${version.version}. Review it below and approve it to use it in Analyze.${warnings.length ? ` Notes: ${warnings.join(" ")}` : ""}`);
      await refresh();
      setOpenId(version.skillId);
    } catch (e) { fail(e); }
    finally {
      setBusy(false);
      if (folderInput.current) folderInput.current.value = "";
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const personal = skills.filter(s => s.scope === "personal");
  const defaults = skills.filter(s => s.scope === "default");

  return (
    <div className="flex-1 overflow-y-auto bg-[#FAFAFB]">
      <div className="max-w-5xl mx-auto px-8 py-8">
        <div className="flex items-start justify-between gap-6 mb-6">
          <div>
            <h1 className="text-[20px] font-semibold text-[#09090B]">Skills</h1>
            <p className="mt-1 text-[13px] text-[#71717A] max-w-xl">
              A skill tells LORA how you want a piece of work done: the steps, the decisions, the tone and the deliverables.
              Upload a skill folder (a <code>SKILL.md</code> with its reference files), review it, approve it, then pick it in Analyze.
            </p>
          </div>
          <div className="flex flex-col items-end gap-2 shrink-0">
            <div className="flex gap-2">
              <button type="button" disabled={busy || !token} onClick={() => folderInput.current?.click()}
                className="inline-flex items-center gap-2 rounded-lg bg-[#09090B] px-3.5 py-2 text-[13px] font-medium text-white disabled:opacity-50">
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <FolderUp className="h-4 w-4" />} Upload skill folder
              </button>
              <button type="button" disabled={busy || !token} onClick={() => fileInput.current?.click()}
                className="inline-flex items-center gap-2 rounded-lg border border-[#E4E4E7] bg-white px-3.5 py-2 text-[13px] font-medium text-[#09090B] disabled:opacity-50">
                <Upload className="h-4 w-4" /> SKILL.md only
              </button>
            </div>
            {isAdmin && (
              <label className="flex items-center gap-2 text-[12px] text-[#52525B]">
                <input type="checkbox" checked={uploadScope === "default"} onChange={e => setUploadScope(e.target.checked ? "default" : "personal")} />
                Upload as a default skill for everyone
              </label>
            )}
            <input ref={folderInput} type="file" multiple hidden onChange={e => void onUpload(e.target.files)} />
            <input ref={fileInput} type="file" accept=".md,.markdown,.txt" multiple hidden onChange={e => void onUpload(e.target.files)} />
          </div>
        </div>

        {notice && <Banner tone="info" onClose={() => setNotice("")}>{notice}</Banner>}
        {error && (
          <Banner tone="error" onClose={() => setError(null)}>
            <p className="font-medium">{error.message}</p>
            {error.problems.length > 0 && <ul className="mt-1 list-disc pl-5">{error.problems.map(p => <li key={p}>{p}</li>)}</ul>}
          </Banner>
        )}

        {loading ? <p className="text-[13px] text-[#A1A1AA]">Loading skills…</p> : (
          <>
            <Section title="Your skills" empty="You have not uploaded a skill yet.">
              {personal.map(s => <SkillRow key={s.skillId} skill={s} open={openId === s.skillId} onToggle={() => setOpenId(openId === s.skillId ? null : s.skillId)} />)}
            </Section>
            <Section title="Default skills" empty="No default skills are available yet.">
              {defaults.map(s => <SkillRow key={s.skillId} skill={s} open={openId === s.skillId} onToggle={() => setOpenId(openId === s.skillId ? null : s.skillId)} />)}
            </Section>
          </>
        )}
      </div>
    </div>
  );

  function SkillRow({ skill, open, onToggle }: { skill: SkillSummary; open: boolean; onToggle: () => void }) {
    return (
      <div className="rounded-xl border border-[#F0F0F1] bg-white">
        <button type="button" onClick={onToggle} className="w-full flex items-start justify-between gap-4 px-5 py-4 text-left">
          <div className="min-w-0">
            <p className="text-[14px] font-semibold text-[#09090B] truncate">{skill.name}</p>
            <p className="mt-0.5 text-[12.5px] text-[#71717A] line-clamp-2">{skill.description}</p>
          </div>
          <StatusBadge skill={skill} />
        </button>
        {open && (
          <SkillReview token={token} skillId={skill.skillId} onChanged={refresh} onError={fail} onNotice={setNotice}
            onClosed={() => setOpenId(null)} />
        )}
      </div>
    );
  }
}

function StatusBadge({ skill }: { skill: SkillSummary }) {
  if (skill.latestStatus === "draft")
    return <span className="shrink-0 rounded-full bg-[#FEF3C7] px-2.5 py-1 text-[11.5px] font-medium text-[#92400E]">Draft v{skill.latestVersion} · needs review</span>;
  if (skill.activeVersion !== null)
    return <span className="shrink-0 rounded-full bg-[#DCFCE7] px-2.5 py-1 text-[11.5px] font-medium text-[#166534]">Approved v{skill.activeVersion}</span>;
  return <span className="shrink-0 rounded-full bg-[#F4F4F5] px-2.5 py-1 text-[11.5px] font-medium text-[#52525B]">v{skill.latestVersion}</span>;
}

function SkillReview({ token, skillId, onChanged, onError, onNotice, onClosed }: {
  token: string; skillId: string; onChanged: () => Promise<void>; onError: (e: unknown) => void; onNotice: (m: string) => void; onClosed: () => void;
}) {
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [fileIndex, setFileIndex] = useState(0);
  const [accepted, setAccepted] = useState<Set<string>>(new Set());
  const [working, setWorking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getSkill(token, skillId, version).then(d => { if (!cancelled) { setDetail(d); setFileIndex(0); setAccepted(new Set()); } }).catch(onError);
    return () => { cancelled = true; };
  }, [token, skillId, version]); // eslint-disable-line react-hooks/exhaustive-deps

  const flags = useMemo(() => {
    const all = detail?.version.flags ?? [];
    return { blocked: all.filter(f => f.severity === "blocked"), review: all.filter(f => f.severity === "review"), unsupported: all.filter(f => f.severity === "unsupported") };
  }, [detail]);

  if (!detail) return <div className="border-t border-[#F0F0F1] px-5 py-4 text-[12.5px] text-[#A1A1AA]">Loading…</div>;
  const v = detail.version;
  const isDraft = v.status === "draft";
  const canApprove = detail.canManage && isDraft && !flags.blocked.length && flags.review.every(f => accepted.has(f.id));
  const file = v.files[fileIndex];

  const run = async (fn: () => Promise<void>) => {
    setWorking(true);
    try { await fn(); } catch (e) { onError(e); } finally { setWorking(false); }
  };

  return (
    <div className="border-t border-[#F0F0F1] px-5 py-4 space-y-4">
      <div className="flex flex-wrap items-center gap-3 text-[12px] text-[#52525B]">
        <label className="flex items-center gap-1.5">Version
          <select value={v.version} onChange={e => setVersion(Number(e.target.value))} className="rounded border border-[#E4E4E7] px-1.5 py-0.5">
            {[...detail.versions].reverse().map(x => <option key={x.version} value={x.version}>v{x.version} · {x.status}</option>)}
          </select>
        </label>
        <span>{v.files.length} file{v.files.length === 1 ? "" : "s"} · {Math.round(v.size / 1000)} k characters</span>
        {v.uses.length > 0 && <span>Uses: {v.uses.map(u => u.version ? `${u.name} v${u.version}` : u.name).join(", ")}</span>}
        {v.copiedFrom && <span>Copied from a default skill</span>}
      </div>

      {flags.blocked.length > 0 && (
        <FlagGroup icon={<Ban className="h-4 w-4 text-[#B91C1C]" />} title="Cannot be approved"
          note="These instructions try to change how LORA checks its work. Change them and upload a new version." flags={flags.blocked} />
      )}
      {flags.review.length > 0 && (
        <FlagGroup icon={<AlertTriangle className="h-4 w-4 text-[#B45309]" />} title="Needs your confirmation"
          note="Tick each point once you have read it and are happy for the skill to run with it." flags={flags.review}
          accepted={isDraft && detail.canManage ? accepted : undefined}
          onToggle={id => setAccepted(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; })} />
      )}
      {flags.unsupported.length > 0 && (
        <FlagGroup icon={<Info className="h-4 w-4 text-[#2563EB]" />} title="Steps LORA does not run"
          note="LORA never runs scripts or connects to outside drives. These steps are replaced by LORA's own tools (for example a download) or reported as not done."
          flags={flags.unsupported} />
      )}

      <RulesPanel rulebook={v.rulebook} canRead={detail.canManage && isDraft} working={working}
        onRead={() => run(async () => {
          if (!window.confirm("Reading the skill's rules uses one AI call (a few cents for a typical skill). Continue?")) return;
          await extractSkillRules(token, skillId, v.version);
          setDetail(await getSkill(token, skillId, v.version));
          onNotice(`Read the rules of "${v.name}". Check them below before approving.`);
        })} />

      <div className="grid grid-cols-[200px_1fr] gap-3">
        <ul className="space-y-1">
          {v.files.map((f, i) => (
            <li key={f.path}>
              <button type="button" onClick={() => setFileIndex(i)}
                className={`w-full flex items-center gap-1.5 rounded px-2 py-1 text-left text-[12px] ${i === fileIndex ? "bg-[#F4F4F5] text-[#09090B]" : "text-[#52525B]"}`}>
                <FileText className="h-3.5 w-3.5 shrink-0" /><span className="truncate">{f.path}</span>
              </button>
            </li>
          ))}
        </ul>
        <pre className="max-h-[360px] overflow-auto rounded-lg bg-[#FAFAFA] border border-[#F0F0F1] p-3 text-[11.5px] leading-[1.55] whitespace-pre-wrap text-[#27272A]">
          {file?.role === "unsupported" ? "Stored with the skill but never run or read." : file?.content}
        </pre>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {detail.canManage && isDraft && (
          <button type="button" disabled={!canApprove || working}
            onClick={() => run(async () => {
              await approveSkill(token, skillId, v.version, [...accepted]);
              onNotice(`"${v.name}" v${v.version} is approved and can be picked in Analyze.`);
              await onChanged();
              setVersion(v.version);
              setDetail(await getSkill(token, skillId, v.version));
            })}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#16A34A] px-3 py-1.5 text-[12.5px] font-medium text-white disabled:opacity-40">
            <CheckCircle2 className="h-4 w-4" /> Approve v{v.version}
          </button>
        )}
        {v.scope === "default" && (
          <button type="button" disabled={working}
            onClick={() => run(async () => { const copy = await copySkill(token, skillId); onNotice(`Copied to your skills as a draft ("${copy.name}"). Review and approve your copy to use it.`); await onChanged(); })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E4E4E7] px-3 py-1.5 text-[12.5px] text-[#09090B]">
            <Copy className="h-4 w-4" /> Copy to my skills
          </button>
        )}
        {detail.canManage && (
          <button type="button" disabled={working}
            onClick={() => { if (window.confirm(`Delete "${v.name}"? Answers that already used it keep their record.`)) void run(async () => { await deleteSkill(token, skillId); onClosed(); await onChanged(); }); }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#FECACA] px-3 py-1.5 text-[12.5px] text-[#B91C1C]">
            <Trash2 className="h-4 w-4" /> Delete
          </button>
        )}
        {working && <Loader2 className="h-4 w-4 animate-spin text-[#71717A]" />}
      </div>
    </div>
  );
}

function FlagGroup({ icon, title, note, flags, accepted, onToggle }: {
  icon: React.ReactNode; title: string; note: string; flags: SkillFlag[]; accepted?: Set<string>; onToggle?: (id: string) => void;
}) {
  return (
    <div className="rounded-lg border border-[#F0F0F1] p-3">
      <p className="flex items-center gap-2 text-[13px] font-semibold text-[#09090B]">{icon}{title}</p>
      <p className="mt-0.5 text-[12px] text-[#71717A]">{note}</p>
      <ul className="mt-2 space-y-2">
        {flags.map(f => (
          <li key={f.id} className="flex items-start gap-2 text-[12px]">
            {accepted && onToggle && <input type="checkbox" className="mt-0.5" checked={accepted.has(f.id)} onChange={() => onToggle(f.id)} />}
            <div>
              <p className="text-[#27272A]"><span className="font-mono text-[11px] text-[#71717A]">{f.file}{f.line ? `:${f.line}` : ""}</span> “{f.excerpt}”</p>
              <p className="text-[#71717A]">{f.reason}</p>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Section({ title, empty, children }: { title: string; empty: string; children: React.ReactNode[] }) {
  return (
    <section className="mb-8">
      <h2 className="mb-3 text-[13px] font-semibold uppercase tracking-wide text-[#71717A]">{title}</h2>
      {children.length ? <div className="space-y-3">{children}</div> : <p className="text-[13px] text-[#A1A1AA]">{empty}</p>}
    </section>
  );
}

function Banner({ tone, onClose, children }: { tone: "info" | "error"; onClose: () => void; children: React.ReactNode }) {
  const style = tone === "error" ? "border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]" : "border-[#BFDBFE] bg-[#EFF6FF] text-[#1E3A8A]";
  return (
    <div className={`mb-5 flex items-start gap-3 rounded-lg border px-4 py-3 text-[12.5px] ${style}`}>
      <div className="flex-1">{children}</div>
      <button type="button" onClick={onClose} aria-label="Dismiss"><X className="h-4 w-4" /></button>
    </div>
  );
}

/** The skill's decision rules as the checker will use them (when the user brings no playbook of their own). */
function RulesPanel({ rulebook, canRead, working, onRead }: { rulebook?: SkillRulebook; canRead: boolean; working: boolean; onRead: () => void }) {
  if (!rulebook && !canRead) return null;
  return (
    <div className="rounded-lg border border-[#F0F0F1] p-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[13px] font-semibold text-[#09090B]">The skill's rules</p>
          <p className="mt-0.5 text-[12px] text-[#71717A]">
            {rulebook
              ? `${rulebook.positions} rule${rulebook.positions === 1 ? "" : "s"} read from the skill, each checked against its own words. When you bring no playbook, clauses are checked against these.`
              : "Optional: read the rules the skill writes down (what is preferred, what is an acceptable fallback, what must change) so clauses can be checked against them when you bring no playbook."}
          </p>
        </div>
        {canRead && (
          <button type="button" disabled={working} onClick={onRead}
            className="shrink-0 rounded-lg border border-[#E4E4E7] px-3 py-1.5 text-[12px] text-[#09090B] disabled:opacity-50">
            {rulebook ? "Read again" : "Read the skill's rules"}
          </button>
        )}
      </div>
      {rulebook && (
        <ul className="mt-2 max-h-[260px] space-y-2 overflow-auto">
          {rulebook.extraction.positions.map(p => (
            <li key={p.topic} className="text-[12px]">
              <p className="font-medium text-[#27272A]">{p.topic}</p>
              <p className="text-[#166534]">Preferred: {p.preferred}</p>
              {p.fallback && <p className="text-[#92400E]">Fallback: {p.fallback}</p>}
              {p.unacceptable && <p className="text-[#B91C1C]">Unacceptable: {p.unacceptable}</p>}
            </li>
          ))}
          {rulebook.rejected.map(r => (
            <li key={`x-${r.topic}`} className="text-[12px] text-[#A1A1AA]">Not used: {r.topic} ({r.reason})</li>
          ))}
        </ul>
      )}
    </div>
  );
}
