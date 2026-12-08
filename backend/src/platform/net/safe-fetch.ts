import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { defaultResolver, isPublicAddress, urlProblem } from "./address-policy.js";
import type { Resolver } from "./address-policy.js";

/** A `fetch` with the subset of options the connector layer and the MCP SDK use. */
export type SafeFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface SafeFetchOptions {
  /** Reach private / loopback addresses too (local development against a local server). Never in production. */
  allowPrivate?: boolean;
  /** Ports other than 80/443 are allowed by default (MCP servers often run on their own port). */
  anyPort?: boolean;
  maxRedirects?: number;
  /** Tests: resolve names without DNS. */
  resolve?: Resolver;
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

/**
 * fetch for URLs that come from configuration or from another server's metadata (MCP servers, OAuth discovery).
 * Every connection — including each redirect hop — is checked at connect time against the address policy, so a DNS
 * answer cannot point it at the cloud metadata service or an internal host after the check. Response bodies stream
 * (MCP uses server-sent events). No credentials in URLs; http(s) only.
 */
export function createSafeFetch(options: SafeFetchOptions = {}): SafeFetch {
  const allow = options.allowPrivate ? () => true : isPublicAddress;
  const resolve = options.resolve ?? defaultResolver;
  const maxRedirects = options.maxRedirects ?? 3;

  return async (input, init = {}) => {
    let url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    let method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    let body = await bodyOf(init.body ?? null);
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    if (init.body instanceof URLSearchParams && !headers.has("content-type")) {
      headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    }

    for (let hop = 0; ; hop++) {
      let problem = urlProblem(url.href, allow, options.anyPort === false ? [] : [url.port]);
      // Single-label hosts ("localhost") are only refused as non-public names; allowed when private hosts are.
      if (options.allowPrivate && problem === "the host is not a public domain name") problem = null;
      if (problem) throw new TypeError(`Request to ${url.host} refused: ${problem}`);
      const response = await requestOnce(url, method, headers, body, allow, resolve, init.signal ?? undefined);
      const location = response.headers.get("location");
      const redirect = response.status >= 300 && response.status < 400 && location && init.redirect !== "manual";
      if (!redirect) return response;
      if (init.redirect === "error") throw new TypeError("Redirect refused");
      if (hop >= maxRedirects) throw new TypeError("Too many redirects");
      await response.body?.cancel().catch(() => undefined);
      const next = new URL(location, url);
      // Never carry credentials to another origin.
      if (next.origin !== url.origin) headers.delete("authorization");
      // 303, and 301/302 after a POST, continue as GET without a body (as browsers do).
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET";
        body = null;
        headers.delete("content-type");
      }
      url = next;
    }
  };
}

async function bodyOf(body: RequestInit["body"]): Promise<Buffer | null> {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return Buffer.from(await new Response(body as never).arrayBuffer());
}

function requestOnce(url: URL, method: string, headers: Headers, body: Buffer | null, allow: (ip: string) => boolean,
  resolve: Resolver, signal: AbortSignal | undefined): Promise<Response> {
  return new Promise((done, fail) => {
    if (signal?.aborted) return fail(signal.reason);
    const lib = url.protocol === "https:" ? https : http;
    // The connection uses this lookup, so the address checked is the address actually connected to.
    const lookup = (hostname: string, lookupOptions: { all?: boolean }, callback: (...args: any[]) => void) => {
      resolve(hostname).then(addresses => {
        const bad = addresses.find(a => !allow(a.address));
        if (!addresses.length || bad) return callback(new Error(`blocked: ${hostname} resolves to a private or reserved address`));
        if (lookupOptions.all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      }, error => callback(error));
    };
    const outgoing: Record<string, string> = {};
    headers.forEach((value, key) => { outgoing[key] = value; });
    if (body) outgoing["content-length"] = String(body.length);
    const req = lib.request(url, { method, headers: outgoing, lookup: lookup as never, agent: false }, res => {
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) value.forEach(v => responseHeaders.append(key, v));
        else if (value !== undefined) responseHeaders.set(key, value);
      }
      const status = res.statusCode ?? 502;
      const stream = NULL_BODY_STATUS.has(status) || method === "HEAD" ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
      if (!stream) res.resume();
      done(new Response(stream, { status, statusText: res.statusMessage, headers: responseHeaders }));
    });
    const onAbort = () => req.destroy(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", error => fail(signal?.aborted ? signal.reason : error));
    req.on("close", () => signal?.removeEventListener("abort", onAbort));
    if (body) req.write(body);
    req.end();
  });
}
