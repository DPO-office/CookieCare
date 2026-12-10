import { useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Pencil,
  PlusCircle,
  ShieldAlert,
  Trash2,
  XCircle,
} from "lucide-react";
import { useAppContext } from "../../../contexts/AppContext";
import { approveExternalAction, rejectExternalAction } from "../api/analyzeApi";
import type { PendingExternalAction } from "../types";

function OperationBadge({ operation, destructive }: { operation: PendingExternalAction["operation"]; destructive: boolean }) {
  if (destructive || operation === "delete") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-[#FEF2F2] px-2 py-0.5 text-[11px] font-semibold text-[#B42318]">
        <Trash2 className="h-3 w-3" strokeWidth={2} />
        Delete
      </span>
    );
  }
  if (operation === "create") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-[#EEF2FF] px-2 py-0.5 text-[11px] font-semibold text-[#4F5BD9]">
        <PlusCircle className="h-3 w-3" strokeWidth={2} />
        Create
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-[#FFF7ED] px-2 py-0.5 text-[11px] font-semibold text-[#B54708]">
      <Pencil className="h-3 w-3" strokeWidth={2} />
      {operation === "edit" ? "Edit" : "Write"}
    </span>
  );
}

/**
 * Guardrail confirmation cards rendered under an Analysis response whenever the agent proposes
 * an external create, edit, or delete action in a connected MCP app or Google Docs/Drive.
 * Nothing executes externally until the user explicitly clicks Approve.
 */
export function ExternalActionCards({
  actions,
  sessionId,
}: {
  actions: PendingExternalAction[];
  sessionId?: string;
}) {
  const { authToken } = useAppContext();
  const [stateById, setStateById] = useState<Record<string, PendingExternalAction>>(() =>
    Object.fromEntries(actions.map((a) => [a.id, a])),
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [errorById, setErrorById] = useState<Record<string, string>>({});

  if (!actions.length || !sessionId) return null;

  const handleDecision = async (action: PendingExternalAction, decision: "approve" | "reject") => {
    if (!authToken || busyId) return;
    setBusyId(action.id);
    setErrorById((prev) => ({ ...prev, [action.id]: "" }));
    try {
      const updated =
        decision === "approve"
          ? await approveExternalAction(authToken, sessionId, action.id)
          : await rejectExternalAction(authToken, sessionId, action.id);
      setStateById((prev) => ({ ...prev, [action.id]: updated }));
    } catch (err) {
      setErrorById((prev) => ({
        ...prev,
        [action.id]: err instanceof Error ? err.message : "Action could not be completed.",
      }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="no-print mt-4 space-y-2.5" aria-label="External action approvals">
      {actions.map((initial) => {
        const action = stateById[initial.id] ?? initial;
        const isPending = action.status === "pending";
        const isBusy = busyId === action.id;
        const isExpanded = expandedId === action.id;
        const err = errorById[action.id] || action.error;

        return (
          <div
            key={action.id}
            className={`overflow-hidden rounded-2xl border bg-white shadow-[0_1px_2px_rgba(16,24,40,0.04)] ${
              action.destructive && isPending
                ? "border-[#FECACA]"
                : action.status === "executed"
                  ? "border-[#BBF7D0]"
                  : "border-[#EAECF0]"
            }`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <span
                  className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                    action.destructive && isPending
                      ? "bg-[#FEF2F2] text-[#D92D20]"
                      : action.status === "executed"
                        ? "bg-[#F0FDF4] text-[#15803D]"
                        : "bg-[#EEF2FF] text-[#4F5BD9]"
                  }`}
                  aria-hidden="true"
                >
                  {action.status === "executed" ? (
                    <CheckCircle2 className="h-4 w-4" strokeWidth={2} />
                  ) : action.status === "rejected" ? (
                    <XCircle className="h-4 w-4 text-[#667085]" strokeWidth={2} />
                  ) : action.destructive ? (
                    <AlertTriangle className="h-4 w-4" strokeWidth={2} />
                  ) : (
                    <ShieldAlert className="h-4 w-4" strokeWidth={2} />
                  )}
                </span>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-semibold text-[#101828]">{action.appName}</span>
                    <OperationBadge operation={action.operation} destructive={action.destructive} />
                    {action.status === "executed" && (
                      <span className="rounded-full bg-[#F0FDF4] px-2 py-0.5 text-[11px] font-semibold text-[#15803D]">
                        Completed
                      </span>
                    )}
                    {action.status === "rejected" && (
                      <span className="rounded-full bg-[#F2F4F7] px-2 py-0.5 text-[11px] font-medium text-[#667085]">
                        Cancelled
                      </span>
                    )}
                  </div>
                  <p className="m-0 mt-1 text-[12.5px] leading-snug text-[#344054]">{action.summary}</p>
                  {action.destructive && isPending && (
                    <p className="m-0 mt-1 text-[11.5px] font-medium text-[#B42318]">
                      Destructive external change — review details carefully before approving.
                    </p>
                  )}
                  {action.resultText && action.status === "executed" && (
                    <p className="m-0 mt-1.5 whitespace-pre-wrap break-words rounded-lg bg-[#F9FAFB] px-2.5 py-1.5 text-[12px] text-[#475467]">
                      {action.resultText}
                    </p>
                  )}
                  {err && (
                    <p className="m-0 mt-1.5 text-[12px] text-[#B42318]" role="alert">
                      {err}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {isPending && (
                  <>
                    <button
                      type="button"
                      disabled={isBusy || !authToken}
                      onClick={() => handleDecision(action, "reject")}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-[#E4E7EC] bg-white px-3 py-1.5 text-[12px] font-medium text-[#344054] transition-colors hover:bg-[#F9FAFB] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={isBusy || !authToken}
                      onClick={() => handleDecision(action, "approve")}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-xl border-none px-3.5 py-1.5 text-[12px] font-semibold text-white shadow-xs transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 ${
                        action.destructive ? "bg-[#D92D20]" : "primary-gradient"
                      }`}
                    >
                      {isBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                      <span>{action.destructive ? "Confirm Delete" : "Approve & Run"}</span>
                    </button>
                  </>
                )}
                {action.status === "executed" && action.webUrl && (
                  <a
                    href={action.webUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex items-center gap-1 rounded-xl border border-[#BBF7D0] bg-[#F0FDF4] px-3 py-1.5 text-[12px] font-semibold text-[#15803D] no-underline transition-colors hover:bg-[#DCFCE7]"
                  >
                    <span>Open</span>
                    <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={2} />
                  </a>
                )}
              </div>
            </div>

            {Object.keys(action.args ?? {}).length > 0 && (
              <div className="border-t border-[#F2F4F7] bg-[#FCFCFD] px-4 py-1.5">
                <button
                  type="button"
                  onClick={() => setExpandedId(isExpanded ? null : action.id)}
                  className="inline-flex cursor-pointer items-center gap-1 border-none bg-transparent p-0 text-[11.5px] font-medium text-[#667085] hover:text-[#101828]"
                >
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition-transform ${isExpanded ? "rotate-180" : ""}`}
                    aria-hidden="true"
                  />
                  <span>{isExpanded ? "Hide request details" : "Inspect request details"}</span>
                </button>
                {isExpanded && (
                  <pre className="mt-2 max-h-48 overflow-auto rounded-lg border border-[#EAECF0] bg-white p-2.5 text-[11px] leading-relaxed text-[#344054]">
                    {JSON.stringify(action.args, null, 2)}
                  </pre>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
