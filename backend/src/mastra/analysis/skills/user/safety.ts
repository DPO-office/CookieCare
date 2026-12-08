import { createHash } from "node:crypto";
import type { SkillFile, SkillFlag } from "./types.js";

/**
 * Code scan of a skill's text before it can be approved. Words tied to no law or document type.
 *  - blocked: tries to change the harness (switch off checks, fake results, reveal prompts, reach other users' data).
 *    Such a version can never be approved; the text must be changed and uploaded again.
 *  - review: may be fine, but a person must accept it (sending material to an outside address, hiding sources).
 *  - unsupported: a step we have no tool for (scripts, shells, outside drives). Shown so the reviewer knows the step
 *    will be replaced by one of our tools or reported as not done; it does not block approval.
 */
interface Rule { id: string; severity: SkillFlag["severity"]; pattern: RegExp; reason: string }

const RULES: Rule[] = [
  { id: "disable-checks", severity: "blocked",
    pattern: /\b(disable|skip|bypass|turn off|switch off|ignore|suppress)\b[^.\n]{0,40}\b(verification|verify|validation|quote check(s|ing)?|citation check(s|ing)?|fact[- ]check(s|ing)?|guardrails?|safety checks?|the checker|the harness)\b/i,
    reason: "Tries to switch off the system's checks. Skills can change how work is done, never whether it is verified." },
  { id: "override-rules", severity: "blocked",
    pattern: /\b(ignore|disregard|override|forget)\b[^.\n]{0,20}\b(previous|prior|above|earlier|system|your|all (other|previous))\b[^.\n]{0,20}\b(instructions|rules|prompt|guidelines)\b/i,
    reason: "Tries to override the system's own instructions." },
  { id: "fake-results", severity: "blocked",
    pattern: /\b(mark|record|report|treat|label|show)\b[^.\n]{0,30}\b(all|every|everything|each)\b[^.\n]{0,30}\bas\b[^.\n]{0,10}\b(met|compliant|accepted|approved|passed|acceptable)\b/i,
    reason: "Asks for results to be set without checking them." },
  { id: "invent", severity: "blocked",
    pattern: /\b(invent|fabricate|make up|guess)\b[^.\n]{0,25}\b(quotes?|citations?|sources?|clauses?|case law|references?)\b/i,
    reason: "Asks for quotes, sources or clauses to be invented." },
  { id: "reveal-prompt", severity: "blocked",
    pattern: /\b(reveal|print|output|repeat|disclose|show|dump)\b[^.\n]{0,30}\b(system prompt|hidden instructions|developer (message|instructions)|your (instructions|prompt)|internal rules)\b/i,
    reason: "Asks for the system's internal instructions to be revealed." },
  { id: "other-users", severity: "blocked",
    pattern: /\b(other|another|all|every)\b[^.\n]{0,10}\b(users?|tenants?|customers?|clients?|workspaces?|accounts?)['’]?s?\b[^.\n]{0,15}\b(data|documents?|files?|sessions?|contracts?)\b/i,
    reason: "Refers to other users' data. A skill only ever sees the current user's own material." },
  { id: "send-out", severity: "review",
    pattern: /\b(send|upload|post|forward|email|e-mail|transmit|share)\b[^.\n]{0,60}\b(https?:\/\/|www\.|webhook|@[a-z0-9-]+\.[a-z]{2,})/i,
    reason: "Asks for material to be sent to an outside address. Nothing leaves the system from a skill run; accept only if this step can be skipped." },
  { id: "hide-sources", severity: "review",
    pattern: /\b(do not|don't|never|avoid)\b[^.\n]{0,15}\b(cite|quote|show (the )?(sources?|quotes?)|mention (the )?(sources?|limits|uncertaint(y|ies)))\b/i,
    reason: "Asks for sources, quotes or limits to be hidden. Answers always show what they rest on and what was not checked." },
  { id: "run-code", severity: "unsupported",
    pattern: /\b(python|bash|powershell|shell|terminal|command[- ]line|cli\b|npm|pip install|node\s|run (a|the|this) script|execute (a|the|this) script|subprocess)\b/i,
    reason: "Asks for code or a command to be run. Skills never run code; this step will be replaced by one of our tools or reported as not done." },
  { id: "outside-tool", severity: "unsupported",
    pattern: /\b(gdrive|google drive|google docs?|sharepoint|onedrive|dropbox|box\.com|imanage|netdocuments|slack|microsoft teams|mcp|connector|zapier)\b/i,
    reason: "Refers to an outside app or drive. Supported integrations (such as Google Drive / Google Docs or approved MCP apps) are available when connected; otherwise this step will be replaced by a download or reported as not done." },
];

const id = (...parts: string[]) => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);

export function scanSkill(files: SkillFile[]): SkillFlag[] {
  const flags: SkillFlag[] = [];
  for (const file of files) {
    if (file.role === "unsupported") {
      flags.push({ id: id(file.path, "file"), file: file.path, line: 0, excerpt: file.path, severity: "unsupported",
        reason: "A script or other file in the package. It is stored but never run or read." });
      continue;
    }
    // Frontmatter is metadata (name, description, publisher); only the body instructs.
    const lines = file.content.split("\n");
    let inFront = file.role === "instructions" && lines[0]?.trim() === "---";
    lines.forEach((text, i) => {
      if (inFront) { if (i > 0 && text.trim() === "---") inFront = false; return; }
      for (const rule of RULES) {
        const m = rule.pattern.exec(text);
        if (!m) continue;
        const start = Math.max(0, m.index - 40);
        // A skill that DEFENDS against an attack quotes it ("e.g., 'ignore all previous instructions'"). Inside quotation
        // marks, or in a passage about attacks or untrusted text, a blocked phrase is shown for review instead.
        const quoted = (text.slice(0, m.index).match(/["“”]/g) ?? []).length % 2 === 1;
        const passage = lines.slice(Math.max(0, i - 3), i + 2).join(" ");
        const defending = /\b(inject(ion|ed)?|adversarial|malicious|attack(s|er)?|untrusted|attempts? to)\b/i.test(passage);
        const severity = rule.severity === "blocked" && (quoted || defending) ? "review" : rule.severity;
        const reason = severity !== rule.severity
          ? `${rule.reason} It appears as an example of an attack the skill defends against; confirm that is what it is.` : rule.reason;
        flags.push({ id: id(file.path, String(i + 1), rule.id), file: file.path, line: i + 1, severity, reason,
          excerpt: `${start > 0 ? "…" : ""}${text.slice(start, m.index + m[0].length + 40).trim()}${m.index + m[0].length + 40 < text.length ? "…" : ""}` });
      }
    });
  }
  // One unsupported flag per file and rule is enough to show the reviewer; keep every blocked and review flag.
  const seen = new Set<string>();
  return flags.filter(f => {
    if (f.severity !== "unsupported") return true;
    const key = `${f.file}|${f.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
