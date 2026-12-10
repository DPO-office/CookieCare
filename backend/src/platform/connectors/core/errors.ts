/**
 * Every failure the connector layer reports is a ConnectorError with a stable `code`. Modules branch on the code
 * (for example, show "Reconnect" on `reauth_required`) and never on message text. Messages are safe to show to the
 * user: they never contain tokens, upstream response bodies or internal identifiers beyond the user's own ids.
 */
export type ConnectorErrorCode =
  | "connectors_disabled"
  | "unknown_connector"
  | "connector_unavailable"
  | "not_connected"
  | "reauth_required"
  | "oauth_state_invalid"
  | "oauth_denied"
  | "scope_missing"
  | "file_not_found"
  | "file_not_accessible"
  | "file_unsupported"
  | "file_too_large"
  | "upstream_rate_limited"
  | "upstream_unavailable"
  | "upstream_error"
  | "timeout"
  | "policy_denied"
  /** The file changed after it was read; the write was refused so nobody's change is overwritten. */
  | "conflict"
  | "invalid_request";

const HTTP_STATUS: Record<ConnectorErrorCode, number> = {
  connectors_disabled: 503,
  unknown_connector: 404,
  connector_unavailable: 503,
  not_connected: 404,
  reauth_required: 409,
  oauth_state_invalid: 400,
  oauth_denied: 400,
  scope_missing: 400,
  file_not_found: 404,
  file_not_accessible: 403,
  file_unsupported: 415,
  file_too_large: 413,
  upstream_rate_limited: 429,
  upstream_unavailable: 502,
  upstream_error: 502,
  timeout: 504,
  policy_denied: 403,
  conflict: 409,
  invalid_request: 400,
};

/** Codes worth retrying automatically for idempotent reads. */
const RETRYABLE: ReadonlySet<ConnectorErrorCode> = new Set(["upstream_rate_limited", "upstream_unavailable", "timeout"]);

export class ConnectorError extends Error {
  readonly code: ConnectorErrorCode;
  /** Extra, user-safe detail for the API response (never secrets). */
  readonly details?: Record<string, unknown>;

  constructor(code: ConnectorErrorCode, message: string, options: { cause?: unknown; details?: Record<string, unknown> } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ConnectorError";
    this.code = code;
    this.details = options.details;
  }

  get httpStatus(): number {
    return HTTP_STATUS[this.code];
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.code);
  }
}

export const isConnectorError = (error: unknown): error is ConnectorError => error instanceof ConnectorError;
