/**
 * Restorable read-only tools whose stale raw outputs can safely be replaced with 1-line stubs once context grows.
 * Planning, state, compliance verdicts, quote verification, and redline writes are never masked.
 */
export const MASKABLE_READ_TOOLS: ReadonlySet<string> = new Set([
  "read_section", "read_page", "search_document", "find_phrases", "read_definitions", "follow_references",
  "document_outline", "lookup_provision", "find_rules", "ledger_report", "ledger_query", "skill_read", "read_note",
]);

function serializedSize(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return value.length;
  try { return JSON.stringify(value).length; } catch { return 0; }
}

function isErrorResult(result: unknown, isErrorFlag?: boolean): boolean {
  if (isErrorFlag) return true;
  if (!result || typeof result !== "object") return false;
  if ("error" in result && Boolean((result as { error?: unknown }).error)) return true;
  if ("isError" in result && Boolean((result as { isError?: unknown }).isError)) return true;
  return false;
}

function isAlreadyMasked(result: unknown): boolean {
  if (typeof result === "string") return result.includes('"masked":true') || result.startsWith("[Earlier output cleared");
  if (!result || typeof result !== "object") return false;
  if ((result as { masked?: unknown }).masked === true) return true;
  // AI SDK tool-result outputs can be `{ type: 'json', value: ... }` or `{ type: 'text', value: ... }`.
  if ("value" in result) return isAlreadyMasked((result as { value?: unknown }).value);
  return false;
}

function makeMaskStub(toolName: string, chars: number) {
  return {
    masked: true,
    tool: toolName,
    summary: `Earlier output (${chars} chars) cleared to save context window. Call ${toolName} again if needed.`,
  };
}

const partKey = (msgIdx: number, partIdx: number) => `${msgIdx}:${partIdx}`;

function assignToolStepGroups(messages: unknown[]): { groupByPart: Map<string, number>; distinctGroups: number[] } {
  const groupByPart = new Map<string, number>();
  const distinctGroups: number[] = [];
  let currentGroup = 0;
  const openGroup = () => {
    currentGroup++;
    distinctGroups.push(currentGroup);
  };

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const m = messages[msgIdx] as Record<string, any> | undefined;
    if (!m || typeof m !== "object") continue;

    if (m.role === "assistant" && m.content && Array.isArray(m.content.parts)) {
      let needNewGroup = true;
      let sawInv = false;
      let lastStepAttr: number | undefined;
      for (let partIdx = 0; partIdx < m.content.parts.length; partIdx++) {
        const part = m.content.parts[partIdx] as Record<string, any> | undefined;
        if (!part || typeof part !== "object") continue;
        if (part.type === "step-start") {
          if (sawInv) { needNewGroup = true; sawInv = false; lastStepAttr = undefined; }
          continue;
        }
        if (part.type === "tool-invocation" && part.toolInvocation?.state === "result") {
          const stepAttr = typeof part.toolInvocation.step === "number" ? part.toolInvocation.step : undefined;
          if (needNewGroup || (sawInv && stepAttr !== undefined && lastStepAttr !== undefined && stepAttr !== lastStepAttr)) {
            openGroup();
            needNewGroup = false;
          }
          sawInv = true;
          lastStepAttr = stepAttr;
          groupByPart.set(partKey(msgIdx, partIdx), currentGroup);
        }
      }
      continue;
    }

    if (m.role === "tool" && Array.isArray(m.content)) {
      let groupOpened = false;
      for (let partIdx = 0; partIdx < m.content.length; partIdx++) {
        const part = m.content[partIdx] as Record<string, any> | undefined;
        if (!part || typeof part !== "object" || part.type !== "tool-result") continue;
        if (!groupOpened) { openGroup(); groupOpened = true; }
        groupByPart.set(partKey(msgIdx, partIdx), currentGroup);
      }
    }
  }
  return { groupByPart, distinctGroups };
}

/**
 * Pure observation masking: replaces bulky older results from restorable read-only tools with 1-line stubs
 * while leaving user messages, protected tools, errors, and the most recent `keepRecentToolSteps` untouched.
 * Handles both MastraDBMessage (`content.parts` `tool-invocation` + `content.toolInvocations`) and AI SDK `tool` messages.
 */
export function maskOldToolOutputs(
  messages: unknown[],
  options: { keepRecentToolSteps?: number; minChars?: number; maskableTools?: ReadonlySet<string> } = {},
): { messages: unknown[]; maskedCount: number; savedChars: number } {
  const keepSteps = Math.max(0, options.keepRecentToolSteps ?? 3);
  const minChars = options.minChars ?? 600;
  const maskable = options.maskableTools ?? MASKABLE_READ_TOOLS;

  const { groupByPart, distinctGroups } = assignToolStepGroups(messages);
  if (!distinctGroups.length) return { messages, maskedCount: 0, savedChars: 0 };

  const protectedGroups = new Set(keepSteps > 0 ? distinctGroups.slice(-keepSteps) : []);
  const cloned = new Map<number, Record<string, any>>();
  let firstChangedIdx = -1;
  let maskedCount = 0;
  let savedChars = 0;

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const m = messages[msgIdx] as Record<string, any> | undefined;
    if (!m || typeof m !== "object") continue;

    if (m.role === "assistant" && m.content && Array.isArray(m.content.parts)) {
      let msgChanged = false;
      const stubByCallId = new Map<string, ReturnType<typeof makeMaskStub>>();

      const newParts = (m.content.parts as Record<string, any>[]).map((part, partIdx) => {
        if (!part || typeof part !== "object" || part.type !== "tool-invocation" || part.toolInvocation?.state !== "result")
          return part;
        const groupId = groupByPart.get(partKey(msgIdx, partIdx));
        const ti = part.toolInvocation as Record<string, any>;
        const name = String(ti.toolName ?? "");
        if (groupId === undefined || protectedGroups.has(groupId) || !maskable.has(name) ||
          isErrorResult(ti.result, Boolean(ti.isError)) || isAlreadyMasked(ti.result))
          return part;
        const chars = serializedSize(ti.result);
        if (chars < minChars) return part;

        const stub = makeMaskStub(name, chars);
        maskedCount++;
        savedChars += Math.max(0, chars - serializedSize(stub));
        msgChanged = true;
        if (typeof ti.toolCallId === "string") stubByCallId.set(ti.toolCallId, stub);
        return { ...part, toolInvocation: { ...ti, result: stub } };
      });

      if (msgChanged) {
        if (firstChangedIdx < 0) firstChangedIdx = msgIdx;
        const nextInvocations = Array.isArray(m.content.toolInvocations)
          ? (m.content.toolInvocations as Record<string, any>[]).map(inv =>
              inv && typeof inv === "object" && typeof inv.toolCallId === "string" && stubByCallId.has(inv.toolCallId)
                ? { ...inv, result: stubByCallId.get(inv.toolCallId) }
                : inv)
          : m.content.toolInvocations;
        cloned.set(msgIdx, {
          ...m,
          content: {
            ...m.content,
            parts: newParts,
            ...(m.content.toolInvocations !== undefined ? { toolInvocations: nextInvocations } : {}),
          },
        });
      }
      continue;
    }

    if (m.role === "tool" && Array.isArray(m.content)) {
      let msgChanged = false;
      const newContent = (m.content as Record<string, any>[]).map((part, partIdx) => {
        if (!part || typeof part !== "object" || part.type !== "tool-result") return part;
        const groupId = groupByPart.get(partKey(msgIdx, partIdx));
        const name = String(part.toolName ?? "");
        const hasResultProp = "result" in part;
        const payload = hasResultProp ? part.result : part.output;
        if (groupId === undefined || protectedGroups.has(groupId) || !maskable.has(name) ||
          isErrorResult(payload, Boolean(part.isError)) || isAlreadyMasked(payload))
          return part;
        const chars = serializedSize(payload);
        if (chars < minChars) return part;

        const stub = makeMaskStub(name, chars);
        const replacement = hasResultProp
          ? stub
          : payload && typeof payload === "object" && "type" in payload
            ? { type: "json", value: stub }
            : stub;
        maskedCount++;
        savedChars += Math.max(0, chars - serializedSize(replacement));
        msgChanged = true;
        return hasResultProp ? { ...part, result: replacement } : { ...part, output: replacement };
      });
      if (msgChanged) {
        if (firstChangedIdx < 0) firstChangedIdx = msgIdx;
        cloned.set(msgIdx, { ...m, content: newContent });
      }
    }
  }

  if (firstChangedIdx < 0) return { messages, maskedCount: 0, savedChars: 0 };

  // Shallow-clone any unmodified messages from firstChangedIdx onwards so Mastra's MessageList preserves order.
  const out = messages.map((m, idx) => {
    if (cloned.has(idx)) return cloned.get(idx)!;
    if (idx > firstChangedIdx && m && typeof m === "object") return { ...(m as Record<string, unknown>) };
    return m;
  });
  return { messages: out, maskedCount, savedChars };
}
