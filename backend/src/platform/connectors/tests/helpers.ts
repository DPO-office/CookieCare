import { randomBytes } from "node:crypto";
import { SecretBox } from "../crypto/secret-box.js";
import type { FetchLike } from "../runtime/http.js";

export const testBox = (id = "k1") => new SecretBox([{ id, key: randomBytes(32) }]);

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

type Handler = (request: RecordedRequest) => Response | Promise<Response>;

/**
 * A fake `fetch`: routes are matched in order by method + URL prefix (or a predicate). Every request is recorded so
 * tests can assert what was sent. Unmatched requests fail loudly.
 */
export class FakeHttp {
  readonly requests: RecordedRequest[] = [];
  private readonly routes: Array<{ method: string; match: (url: string) => boolean; handler: Handler; times: number }> = [];

  on(method: string, match: string | ((url: string) => boolean), handler: Handler, times = Infinity): this {
    const matcher = typeof match === "string" ? (url: string) => url.startsWith(match) : match;
    this.routes.push({ method, match: matcher, handler, times });
    return this;
  }

  readonly fetch: FetchLike = async (input, init = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
    const body = typeof init.body === "string"
      ? init.body
      : init.body instanceof Uint8Array
        ? Buffer.from(init.body).toString("utf8")
        : "";
    const request: RecordedRequest = { url: input, method: init.method ?? "GET", headers, body };
    this.requests.push(request);
    if (init.signal?.aborted) throw init.signal.reason;
    const route = this.routes.find(r => r.times > 0 && r.method === request.method && r.match(input));
    if (!route) throw new Error(`FakeHttp: no route for ${request.method} ${input}`);
    route.times--;
    return route.handler(request);
  };

  count(predicate: (request: RecordedRequest) => boolean): number {
    return this.requests.filter(predicate).length;
  }
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export const bytes = (status: number, data: Uint8Array | string, headers: Record<string, string> = {}) =>
  new Response(typeof data === "string" ? new TextEncoder().encode(data) : data, { status, headers });

/** An unsigned ID token with the given claims (the adapter does not check signatures; see google-oauth.ts). */
export function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.signature`;
}

export const noSleep = async () => undefined;

export const silentLogger = { warn: () => undefined, error: () => undefined };
