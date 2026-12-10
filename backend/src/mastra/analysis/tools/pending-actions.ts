import { newId } from "../schemas/common.js";
import { makeTraceStep } from "../schemas/trace.js";
import type { LeadContext } from "./lead-tools.js";

export type ExternalOperation = "create" | "edit" | "delete" | "write";
export type ExternalActionStatus = "pending" | "executed" | "rejected" | "failed";

/**
 * One external write/create/edit/delete action proposed by the agent and held by code until
 * the user explicitly clicks Approve in the Analysis UI.
 */
export interface PendingExternalAction {
  id: string;
  sessionId: string;
  kind: "mcp" | "google-drive";
  connectionId: string | null;
  appName: string;
  toolName: string;
  operation: ExternalOperation;
  destructive: boolean;
  summary: string;
  args: Record<string, unknown>;
  status: ExternalActionStatus;
  createdAt: string;
  resolvedAt?: string;
  resultText?: string;
  webUrl?: string | null;
  error?: string;
}

const MAX_PENDING_PER_TURN = 5;
const MAX_DELETES_PER_TURN = 2;

const DELETE_RE = /\b(delete|remove|trash|purge|destroy|drop|archive|revoke|unlink|clear)\b/i;
const CREATE_RE = /\b(create|add|new|insert|post|upload|save|publish|send|make|append)\b/i;
const EDIT_RE = /\b(update|edit|patch|modify|replace|rename|move|set|write|change|assign)\b/i;

/**
 * Returns null if the tool is strictly read-only, or the write operation class otherwise.
 * Note: when `readOnly` is omitted by a legacy test mock, callers should treat it as read-only
 * ONLY when `strictDefault` is false; in production `analysis-apps.ts` always supplies booleans.
 */
export function classifyToolOperation(
  toolName: string,
  readOnly: boolean | undefined,
  destructive: boolean | undefined,
  options: { strictDefault?: boolean } = {},
): ExternalOperation | null {
  const normalized = toolName
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[-_./:]+/g, " ");
  const isDestructive = Boolean(destructive) || DELETE_RE.test(normalized);
  if (isDestructive) return "delete";
  if (readOnly === true) return null;
  if (readOnly === undefined && !options.strictDefault) return null;
  if (CREATE_RE.test(normalized)) return "create";
  if (EDIT_RE.test(normalized)) return "edit";
  return "write";
}

/** Short, readable preview of an external write action for the confirmation card. */
export function buildActionSummary(
  appName: string,
  toolName: string,
  operation: ExternalOperation,
  args: Record<string, unknown>,
): string {
  const verb =
    operation === "delete" ? "Delete" :
    operation === "create" ? "Create" :
    operation === "edit" ? "Update" : "Modify";
  const labelKey = ["title", "name", "subject", "fileName", "path", "id", "pageId", "page_id", "docId", "documentId", "issueKey", "channel"]
    .find(k => typeof args[k] === "string" && String(args[k]).trim().length > 0);
  const target = labelKey ? `: "${String(args[labelKey]).trim().slice(0, 80)}"` : "";
  return `${verb} in ${appName} (${toolName})${target}`;
}

export function queuePendingAction(
  ctx: LeadContext,
  input: {
    kind: "mcp" | "google-drive";
    connectionId: string | null;
    appName: string;
    toolName: string;
    operation: ExternalOperation;
    destructive: boolean;
    args: Record<string, unknown>;
    summary?: string;
  },
): { ok: true; action: PendingExternalAction } | { ok: false; error: string } {
  const list = (ctx.pendingActions ??= []);
  if (list.length >= MAX_PENDING_PER_TURN) {
    return {
      ok: false,
      error: `At most ${MAX_PENDING_PER_TURN} external changes can be queued for approval in one turn.`,
    };
  }
  if (input.operation === "delete") {
    const deleteCount = list.filter(a => a.operation === "delete").length;
    if (deleteCount >= MAX_DELETES_PER_TURN) {
      return {
        ok: false,
        error: `Bulk deletions are blocked for safety (at most ${MAX_DELETES_PER_TURN} delete proposals per turn).`,
      };
    }
  }
  const action: PendingExternalAction = {
    id: newId("act"),
    sessionId: ctx.sessionId,
    kind: input.kind,
    connectionId: input.connectionId,
    appName: input.appName,
    toolName: input.toolName,
    operation: input.operation,
    destructive: input.destructive || input.operation === "delete",
    summary: input.summary ?? buildActionSummary(input.appName, input.toolName, input.operation, input.args),
    args: input.args,
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  list.push(action);
  ctx.onTrace?.(makeTraceStep(
    `approval-${action.id}`,
    `Waiting for approval: ${action.appName} (${action.operation})`,
    "warn",
    { stage: "lead", detail: action.summary },
  ));
  return { ok: true, action };
}

/**
 * In-memory atomic lock & overlay for resolved actions so an approved/rejected action
 * can never be double-executed even on concurrent clicks or before history reload.
 */
const resolvedOverlay = new Map<string, PendingExternalAction>();
const inFlight = new Set<string>();

export function getResolvedAction(actionId: string): PendingExternalAction | undefined {
  return resolvedOverlay.get(actionId);
}

export function applyResolvedOverlay(actions: PendingExternalAction[] | undefined): PendingExternalAction[] | undefined {
  if (!actions?.length) return actions;
  return actions.map(a => resolvedOverlay.get(a.id) ?? a);
}

export function tryLockAction(actionId: string): boolean {
  if (inFlight.has(actionId)) return false;
  const existing = resolvedOverlay.get(actionId);
  if (existing && existing.status !== "pending") return false;
  inFlight.add(actionId);
  return true;
}

export function finishLockedAction(action: PendingExternalAction): PendingExternalAction {
  inFlight.delete(action.id);
  resolvedOverlay.set(action.id, action);
  return action;
}

export function releaseActionLock(actionId: string): void {
  inFlight.delete(actionId);
}
