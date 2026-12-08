/**
 * Runs a connector's OAuth sign-in in a popup and resolves with the outcome the callback page reports
 * (backend/src/platform/connectors/http/callback-page.ts).
 *
 * The result can arrive two ways: a same-origin BroadcastChannel (works even when the provider's
 * Cross-Origin-Opener-Policy severs window.opener) and window.postMessage from the opener (origin-checked).
 *
 * Severed openers also make `popup.closed` read true while the user is still signing in, so a closed popup is only
 * believed once focus has come back to this window and no result arrived within a short grace period.
 */

const CHANNEL = "lora-connectors";
const MESSAGE_TYPE = "connector-oauth-result";
const GRACE_MS = 2500;
const TIMEOUT_MS = 10 * 60_000;

export type ConnectOutcome =
  | { status: "connected"; connectionId: string; accountLabel: string | null }
  | { status: "error"; code: string; message: string }
  | { status: "cancelled" }
  | { status: "blocked" };

interface CallbackMessage {
  type: string;
  status: "connected" | "error";
  connectorId: string;
  connectionId?: string;
  accountLabel?: string | null;
  code?: string;
  message?: string;
}

const isCallbackMessage = (data: unknown, connectorId: string): data is CallbackMessage =>
  !!data && typeof data === "object" && (data as CallbackMessage).type === MESSAGE_TYPE && (data as CallbackMessage).connectorId === connectorId;

/**
 * Must be called directly from a click handler: the popup is opened synchronously (before any await) so browsers do
 * not block it, then pointed at the provider once the server has issued the sign-in URL.
 */
export function connectWithPopup(
  connectorId: string,
  getAuthorizationUrl: () => Promise<string>,
  options: { signal?: AbortSignal } = {}
): Promise<ConnectOutcome> {
  const width = 520;
  const height = 680;
  const left = Math.max(0, window.screenX + (window.outerWidth - width) / 2);
  const top = Math.max(0, window.screenY + (window.outerHeight - height) / 2);
  const popup = window.open("", `lora-connect-${connectorId}`, `popup=yes,width=${width},height=${height},left=${left},top=${top}`);
  if (!popup) return Promise.resolve({ status: "blocked" });
  try {
    popup.document.title = "Connecting…";
    popup.document.body.style.cssText = "font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#4b5563";
    popup.document.body.textContent = "Opening sign-in…";
  } catch {
    // Cosmetic only.
  }

  return new Promise<ConnectOutcome>((resolve) => {
    let settled = false;
    let graceTimer: number | undefined;
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL) : null;

    const finish = (outcome: ConnectOutcome) => {
      if (settled) return;
      settled = true;
      channel?.close();
      window.removeEventListener("message", onWindowMessage);
      window.removeEventListener("focus", checkClosed);
      window.clearInterval(poll);
      window.clearTimeout(timeout);
      window.clearTimeout(graceTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (outcome.status !== "connected" && outcome.status !== "error") {
        try { popup.close(); } catch { /* already gone */ }
      }
      resolve(outcome);
    };

    const deliver = (data: CallbackMessage) => finish(data.status === "connected"
      ? { status: "connected", connectionId: data.connectionId ?? "", accountLabel: data.accountLabel ?? null }
      : { status: "error", code: data.code ?? "unknown", message: data.message ?? "The connection did not complete." });

    const onWindowMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (isCallbackMessage(event.data, connectorId)) deliver(event.data);
    };
    if (channel) channel.onmessage = (event) => { if (isCallbackMessage(event.data, connectorId)) deliver(event.data); };
    window.addEventListener("message", onWindowMessage);

    const popupClosed = () => { try { return popup.closed; } catch { return false; } };
    const checkClosed = () => {
      if (settled || graceTimer !== undefined || !popupClosed() || !document.hasFocus()) return;
      graceTimer = window.setTimeout(() => finish({ status: "cancelled" }), GRACE_MS);
    };
    window.addEventListener("focus", checkClosed);
    const poll = window.setInterval(checkClosed, 1000);
    const timeout = window.setTimeout(() => finish({ status: "error", code: "timeout", message: "Sign-in took too long. Please try again." }), TIMEOUT_MS);

    const onAbort = () => finish({ status: "cancelled" });
    if (options.signal?.aborted) { onAbort(); return; }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    getAuthorizationUrl().then(
      (url) => { if (!settled) popup.location.href = url; },
      (error: unknown) => {
        try { popup.close(); } catch { /* ignore */ }
        finish({ status: "error", code: (error as { code?: string })?.code ?? "unknown",
          message: error instanceof Error ? error.message : "Could not start the sign-in." });
      }
    );
  });
}
