import { ConnectorError, isConnectorError } from "../core/errors.js";

/** The subset of `fetch` the connector layer needs; injected so tests never touch the network. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpOptions {
  timeoutMs: number;
  /** Caller cancellation (e.g. the user cancelled an analysis). */
  signal?: AbortSignal;
}

/**
 * fetch with a deadline that covers the whole exchange, including reading the body (the same signal aborts the body
 * stream). Network failures and deadlines become typed ConnectorErrors; a caller's own abort is re-thrown as is.
 */
export async function fetchWithDeadline(fetchImpl: FetchLike, url: string, init: RequestInit, options: HttpOptions):
  Promise<{ response: Response; signal: AbortSignal }> {
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  try {
    const response = await fetchImpl(url, { ...init, signal, redirect: init.redirect ?? "follow" });
    return { response, signal };
  } catch (error) {
    throw translateAbort(error, options.signal, deadline);
  }
}

function translateAbort(error: unknown, callerSignal: AbortSignal | undefined, deadline: AbortSignal): unknown {
  if (callerSignal?.aborted) return callerSignal.reason ?? error;
  if (deadline.aborted) return new ConnectorError("timeout", "The connected service took too long to respond.", { cause: error });
  if (isConnectorError(error)) return error;
  return new ConnectorError("upstream_unavailable", "The connected service could not be reached.", { cause: error });
}

/**
 * Reads a response body but never more than `maxBytes`: a declared Content-Length over the cap is refused before
 * reading, and a body that grows past the cap is cancelled mid-stream.
 */
export async function readBodyCapped(response: Response, maxBytes: number, onTooLarge: () => ConnectorError,
  abort?: { callerSignal?: AbortSignal; signal?: AbortSignal }): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw onTooLarge();
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw onTooLarge();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (isConnectorError(error)) throw error;
    if (abort?.callerSignal?.aborted) throw abort.callerSignal.reason ?? error;
    if (abort?.signal?.aborted) throw new ConnectorError("timeout", "The connected service took too long to respond.", { cause: error });
    throw new ConnectorError("upstream_unavailable", "The connection to the service dropped while downloading.", { cause: error });
  }
  return Buffer.concat(chunks, total);
}

/** Reads a small JSON body (provider metadata / OAuth responses), capped at 1 MB. */
export async function readJson<T = unknown>(response: Response, signal?: AbortSignal): Promise<T> {
  const body = await readBodyCapped(response, 1024 * 1024,
    () => new ConnectorError("upstream_error", "The connected service sent an unexpectedly large response."), { signal });
  if (!body.length) return {} as T;
  try {
    return JSON.parse(body.toString("utf8")) as T;
  } catch (error) {
    throw new ConnectorError("upstream_error", "The connected service sent a response that could not be read.", { cause: error });
  }
}

export interface RetryOptions {
  attempts: number;
  baseDelayMs: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  /** Test hook. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/**
 * Retries ConnectorErrors marked retryable (rate limits, unavailable, timeouts) with exponential backoff and full
 * jitter, honouring a server-provided `retryAfterMs` detail. Use only for idempotent operations.
 */
export async function withRetry<T>(operation: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => defaultSleep(ms, options.signal));
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= options.attempts || !isConnectorError(error) || !error.retryable || options.signal?.aborted) throw error;
      const retryAfter = Number(error.details?.retryAfterMs);
      const backoff = Math.min(options.maxDelayMs ?? 5000, options.baseDelayMs * 2 ** (attempt - 1));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, options.maxDelayMs ?? 5000)
        : Math.round(Math.random() * backoff);
      await sleep(delay);
    }
  }
}

/** Parses a Retry-After header (seconds or HTTP date) into milliseconds. */
export function retryAfterMs(response: Response, now = Date.now()): number | null {
  const header = response.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}
