import type { ConversationMessage, SessionMemory } from "../storage.js";
import { estimateMessagesTokens, estimateTokens } from "./tokens.js";

export const VERBATIM_TAIL_MESSAGES = 4;
export const VERBATIM_TAIL_MAX_TOKENS = 8_000;
export const ASSISTANT_STUB_MIN_CHARS = 3_000;
export const OLDER_USER_MAX_CHARS = 4_000;
export const GIANT_PASTE_MIN_CHARS = 3_000;

export type ChatTurnMessage = { role: "user"; content: string } | { role: "assistant"; content: string };

/**
 * Replaces a bulky older assistant report with a deterministic, restorable pointer so the model knows what
 * checks, skills, or suggested changes happened without re-reading multi-page formatting on every step.
 * Full text remains untouched in `analysis_messages` for the user interface.
 */
export function stubAssistantMessage(msg: ConversationMessage): string {
  if (msg.role !== "assistant" || msg.text.length <= ASSISTANT_STUB_MIN_CHARS) return msg.text;
  const lines = ["[Earlier detailed response condensed to save context — full text remains visible to the user.]"];
  if (msg.meta?.traceSummary) lines.push(`Summary: ${msg.meta.traceSummary}`);
  if (msg.meta?.runIds?.length)
    lines.push(`Recorded checks: ${msg.meta.runIds.join(", ")} (use ledger_query or ledger_report for exact findings or quotes).`);
  if (msg.meta?.skill)
    lines.push(`Skill run: ${msg.meta.skill.name} v${msg.meta.skill.version}${msg.meta.skill.stopReason ? ` (${msg.meta.skill.stopReason})` : ""}.`);
  if (msg.meta?.redlines?.length)
    lines.push(`Suggested changes saved: ${msg.meta.redlines.map(r => `${r.docName} (${r.count})`).join(", ")}.`);
  const opening = msg.text.replace(/\s+/g, " ").trim().slice(0, 280);
  if (opening) lines.push(`Opening: "${opening}…"`);
  return lines.join("\n");
}

function olderUserText(text: string): string {
  if (text.length <= OLDER_USER_MAX_CHARS) return text;
  return `${text.slice(0, 1_200).trimEnd()}\n\n[...earlier long message truncated (${text.length} chars total); full text remains stored in session history.]`;
}

/** Formats a stored user message for LLM replay: long pastes stay condensed via their AnalysisDocument pointer even in the recent tail. */
export function formatReplayUserMessage(msg: ConversationMessage, isOlder: boolean): string {
  if (msg.pastedDoc) {
    const p = msg.pastedDoc;
    return `${p.instruction}\n\n[Long pasted text (${p.chars} chars) was automatically saved as document ${p.docId} (${p.name}). Read or check it using document tools.]`;
  }
  return isOlder ? olderUserText(msg.text) : msg.text;
}

export interface HistoryWindowResult {
  replay: ChatTurnMessage[];
  uncompacted: ConversationMessage[];
  uncompactedTokens: number;
  stubbedCount: number;
  trimmedCount: number;
}

/**
 * Builds the token-budgeted replay history for one Lead Agent turn:
 * - Excludes messages already folded into `memory.compactedThroughSeq`.
 * - Keeps the last `verbatimTail` messages (at least the last 2) verbatim, within `VERBATIM_TAIL_MAX_TOKENS`.
 * - Replaces automatically filed giant pastes with their document pointer even in the recent tail.
 * - Keeps older user messages exact and stubs bulky older assistant replies with zero LLM calls.
 * - Drops oldest turn pairs if an extreme session exceeds `maxHistoryTokens` (never leaving an orphan leading assistant message or dropping the last 2).
 */
export function buildHistoryWindow(input: {
  messages: ConversationMessage[];
  memory: SessionMemory | null;
  currentUserMessage: string;
  maxHistoryTokens: number;
  verbatimTail?: number;
}): HistoryWindowResult {
  const throughSeq = input.memory?.compactedThroughSeq ?? 0;
  const uncompacted = input.messages.filter(m => typeof m.seq !== "number" || m.seq > throughSeq);
  const tailCount = Math.max(0, Math.min(input.verbatimTail ?? VERBATIM_TAIL_MESSAGES, uncompacted.length));
  const splitAt = uncompacted.length - tailCount;
  const older = uncompacted.slice(0, splitAt);
  const tail = uncompacted.slice(splitAt);

  let stubbedCount = 0;
  const replayOlder: ChatTurnMessage[] = older.map(m => {
    if (m.role === "user") return { role: "user", content: formatReplayUserMessage(m, true) };
    const content = stubAssistantMessage(m);
    if (content !== m.text) stubbedCount++;
    return { role: "assistant", content };
  });

  const tailRaw: ChatTurnMessage[] = tail.map(m => ({
    role: m.role,
    content: m.role === "user" ? formatReplayUserMessage(m, false) : m.text,
  }));
  const overTail = tail.length > 2 && estimateMessagesTokens(tailRaw) > VERBATIM_TAIL_MAX_TOKENS;
  const replayTail: ChatTurnMessage[] = tail.map((m, i) => {
    if (m.role === "user") return { role: "user", content: formatReplayUserMessage(m, false) };
    if (overTail && i < tail.length - 2) {
      const content = stubAssistantMessage(m);
      if (content !== m.text) stubbedCount++;
      return { role: "assistant", content };
    }
    return { role: "assistant", content: m.text };
  });

  const replay = [...replayOlder, ...replayTail];
  const tokenCosts = replay.map(m => estimateTokens(m.content) + 8);
  let totalReplayTokens = tokenCosts.reduce((sum, n) => sum + n, 0);
  const uncompactedTokens = totalReplayTokens;
  const currentTokens = estimateTokens(input.currentUserMessage) + 8;

  let trimmedCount = 0;
  const dropFront = () => {
    replay.shift();
    totalReplayTokens -= tokenCosts.shift() ?? 0;
    trimmedCount++;
  };
  while (replay.length > 2 && totalReplayTokens + currentTokens > input.maxHistoryTokens) {
    if (replay.length > 3 && replay[0]?.role === "user" && replay[1]?.role === "assistant") {
      dropFront();
      dropFront();
    } else {
      dropFront();
    }
  }
  while (replay.length > 2 && replay[0]?.role === "assistant") {
    dropFront();
  }

  return { replay, uncompacted, uncompactedTokens, stubbedCount, trimmedCount };
}

/**
 * Detects large pasted text inside a user prompt (> 3,000 chars) so it can be stored cleanly as an indexed
 * AnalysisDocument while keeping the original message verbatim in `analysis_messages`.
 */
export function extractGiantPaste(message: string): { instruction: string; pastedText: string; title: string } | null {
  const trimmed = message.trim();
  if (trimmed.length <= GIANT_PASTE_MIN_CHARS) return null;
  if (!trimmed.includes("\n") && trimmed.length <= 6_000) return null;

  const fenced = /```[^\n]*\n([\s\S]{2500,}?)\n```/.exec(trimmed);
  if (fenced) {
    const pastedText = fenced[1]!.trim();
    const around = `${trimmed.slice(0, fenced.index).trim()} ${trimmed.slice(fenced.index + fenced[0].length).trim()}`.trim();
    if (around.length <= 600) {
      return {
        instruction: around || "Review the pasted document attached from my message.",
        pastedText,
        title: "Pasted text",
      };
    }
  }

  const firstBreak = trimmed.indexOf("\n\n");
  if (firstBreak > 0 && firstBreak <= 600) {
    const head = trimmed.slice(0, firstBreak).trim();
    const rest = trimmed.slice(firstBreak + 2).trim();
    if (rest.length >= 2_500) return { instruction: head, pastedText: rest, title: "Pasted text" };
  }

  const lastBreak = trimmed.lastIndexOf("\n\n");
  if (lastBreak > 2_500) {
    const body = trimmed.slice(0, lastBreak).trim();
    const tail = trimmed.slice(lastBreak + 2).trim();
    if (body.length >= 2_500 && tail.length > 0 && tail.length <= 600)
      return { instruction: tail, pastedText: body, title: "Pasted text" };
  }

  if (trimmed.length >= 2_500) {
    return {
      instruction: "Review the pasted document attached from my message.",
      pastedText: trimmed,
      title: "Pasted text",
    };
  }
  return null;
}
