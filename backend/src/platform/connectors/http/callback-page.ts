import { randomBytes } from "node:crypto";

export interface CallbackOutcome {
  status: "connected" | "error";
  connectorId: string;
  connectionId?: string;
  accountLabel?: string | null;
  code?: string;
  message?: string;
}

/** The channel and message type the frontend listens for (frontend/src/features/connectors/connectPopup.ts). */
export const CONNECTOR_CHANNEL = "lora-connectors";
export const CONNECTOR_MESSAGE_TYPE = "connector-oauth-result";

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));

/**
 * The page the OAuth popup lands on. It reports the outcome to the app window and closes itself.
 *
 * Two delivery paths, because a provider's Cross-Origin-Opener-Policy can sever `window.opener` during the sign-in:
 *  - BroadcastChannel: same-origin only, works without an opener;
 *  - window.opener.postMessage with an explicit target origin (never "*").
 * The message carries no secrets. The page runs under a strict CSP with a per-response nonce.
 */
export function renderCallbackPage(outcome: CallbackOutcome, appOrigin: string): { html: string; nonce: string } {
  const nonce = randomBytes(16).toString("base64");
  const message = JSON.stringify({ type: CONNECTOR_MESSAGE_TYPE, ...outcome }).replace(/</g, "\\u003c");
  const origin = JSON.stringify(appOrigin).replace(/</g, "\\u003c");
  const channel = JSON.stringify(CONNECTOR_CHANNEL);
  const heading = outcome.status === "connected" ? "Connected" : "Connection failed";
  const body = outcome.status === "connected"
    ? `Your account${outcome.accountLabel ? ` (${escapeHtml(outcome.accountLabel)})` : ""} is connected. You can close this window.`
    : escapeHtml(outcome.message ?? "Something went wrong. Close this window and try again.");

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading}</title>
<style nonce="${nonce}">body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#FAFAFB;color:#1f2937}main{max-width:420px;padding:32px;text-align:center}h1{font-size:18px;margin:0 0 8px}p{font-size:14px;line-height:1.5;color:#4b5563;margin:0}</style>
</head><body><main><h1>${heading}</h1><p>${body}</p></main>
<script nonce="${nonce}">
(function () {
  var message = ${message};
  try { var channel = new BroadcastChannel(${channel}); channel.postMessage(message); channel.close(); } catch (e) {}
  try { if (window.opener && !window.opener.closed) window.opener.postMessage(message, ${origin}); } catch (e) {}
  setTimeout(function () { window.close(); }, ${outcome.status === "connected" ? 400 : 4000});
})();
</script></body></html>`;
  return { html, nonce };
}
