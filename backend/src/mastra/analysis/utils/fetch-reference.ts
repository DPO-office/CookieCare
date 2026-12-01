import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

/**
 * Fetches a page a document links to (a sub-processor list, a security policy) as a dated, hashed snapshot.
 * Guards: http(s) on the default ports only, no credentials in the URL, every address checked at connect time
 * (so a DNS answer cannot switch to a private address after the check), every redirect hop checked again,
 * time and size limits, PDF/HTML/text only, and pages that are empty without JavaScript count as failures.
 */

export interface FetchLimits { timeoutMs: number; maxBytes: number; maxRedirects: number }
export const FETCH_LIMITS: FetchLimits = { timeoutMs: 10_000, maxBytes: 5 * 1024 * 1024, maxRedirects: 3 };

export type FetchResult =
  | { ok: true; url: string; finalUrl: string; contentType: string; sha256: string; fetchedAt: string;
      text: string; pageBreaks?: number[]; links?: { url: string; page: number; anchorText: string }[] }
  | { ok: false; url: string; reason: string };

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;

export interface FetchOptions {
  limits?: Partial<FetchLimits>;
  /** For tests: resolve names without DNS. */
  resolve?: Resolver;
  /** For tests only: widen which addresses may be reached. Production uses isPublicAddress. */
  allowAddress?: (ip: string) => boolean;
  /** For tests only: a local test server cannot listen on 80/443. */
  allowPorts?: string[];
}

type PdfExtractor = (b: Buffer, mime: string) => Promise<{
  text: string;
  pageBreaks?: number[];
  links?: { url: string; page: number; anchorText: string }[];
}>;

let registeredPdfExtractor: PdfExtractor | null = null;

/** Lets the bundled app supply extractText statically so esbuild bundles do not rely on runtime relative import(). */
export function registerPdfExtractor(fn: PdfExtractor): void {
  registeredPdfExtractor = fn;
}

// Two lists: Node's BlockList also matches IPv4 addresses against IPv4-mapped IPv6 ranges, so one list holding
// ::ffff:0:0/96 would block every IPv4 address.
const BLOCKED_V4 = new BlockList(), BLOCKED_V6 = new BlockList();
for (const [net, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) BLOCKED_V4.addSubnet(net, prefix, "ipv4");
// ::ffff:0:0/96 (IPv4-mapped in hex form) and 64:ff9b::/96 (NAT64) could reach private IPv4 space: blocked whole.
for (const [net, prefix] of [["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) BLOCKED_V6.addSubnet(net, prefix, "ipv6");

/** True only for addresses on the public internet: no loopback, private, link-local (cloud metadata), CGNAT or reserved ranges. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (!family) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isPublicAddress(mapped[1]!);
  return family === 4 ? !BLOCKED_V4.check(ip, "ipv4") : !BLOCKED_V6.check(ip, "ipv6");
}

const defaultResolver: Resolver = host => new Promise((resolve, reject) =>
  dnsLookup(host, { all: true }, (error, addresses) => error ? reject(error) : resolve(addresses)));

/** Why a URL may not be requested at all, or null. Checked for the first URL and every redirect target. */
export function urlProblem(raw: string, allowAddress: (ip: string) => boolean = isPublicAddress, allowPorts: string[] = []): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return "not a valid URL"; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return `the ${url.protocol} scheme is not allowed`;
  if (url.username || url.password) return "URLs with credentials are not allowed";
  if (url.port && url.port !== "80" && url.port !== "443" && !allowPorts.includes(url.port)) return "only the standard web ports are allowed";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !allowAddress(host)) return "the address is private or reserved";
  if (!host.includes(".") && !isIP(host)) return "the host is not a public domain name";
  return null;
}

type Raw = { status: number; location: string | null; contentType: string; body: Buffer };

function requestOnce(url: URL, limits: FetchLimits, resolve: Resolver, allow: (ip: string) => boolean, deadline: number): Promise<Raw> {
  return new Promise((done, fail) => {
    const lib = url.protocol === "https:" ? https : http;
    // The connection uses this lookup, so the address checked is the address connected to.
    const lookup = (hostname: string, options: { all?: boolean }, callback: (...args: any[]) => void) => {
      resolve(hostname).then(addresses => {
        const bad = addresses.find(a => !allow(a.address));
        if (!addresses.length || bad) return callback(new Error(`blocked: ${hostname} resolves to a private or reserved address`));
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0]!.address, addresses[0]!.family);
      }, error => callback(error));
    };
    const req = lib.request(url, { method: "GET", lookup: lookup as never, agent: false, headers: {
      "User-Agent": "Mozilla/5.0 (compatible; DocumentReferenceFetcher/1.0)",
      Accept: "application/pdf, text/html, application/xhtml+xml, text/plain;q=0.8", "Accept-Encoding": "identity" } }, res => {
      const status = res.statusCode ?? 0;
      const location = typeof res.headers.location === "string" ? res.headers.location : null;
      const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
      if (status >= 300 && status < 400) { res.resume(); return done({ status, location, contentType, body: Buffer.alloc(0) }); }
      const declared = Number(res.headers["content-length"] ?? 0);
      if (declared > limits.maxBytes) { req.destroy(); return fail(new Error(`the file is larger than ${limits.maxBytes} bytes`)); }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        // Reject first: a destroyed response can still emit "end", which must not look like an empty file.
        if (size > limits.maxBytes) { fail(new Error(`the file is larger than ${limits.maxBytes} bytes`)); req.destroy(); return; }
        chunks.push(chunk);
      });
      res.on("end", () => done({ status, location, contentType, body: Buffer.concat(chunks) }));
      res.on("error", fail);
    });
    const timer = setTimeout(() => req.destroy(new Error(`no answer within ${limits.timeoutMs / 1000}s`)), Math.max(1, deadline - Date.now()));
    req.on("error", error => { clearTimeout(timer); fail(error); });
    req.on("close", () => clearTimeout(timer));
    req.end();
  });
}

/** Extracts readable text from an HTML page. Scripts, styles and navigation chrome are dropped. */
export function htmlToText(html: string): string {
  const named: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", ndash: "–", mdash: "—",
    rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", copy: "©", reg: "®", euro: "€" };
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|head|nav|footer)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(br|hr)\b[^>]*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(td|th)\s*>/gi, " | ")
    .replace(/<\/?(p|div|section|article|main|header|h[1-6]|ul|ol|li|tr|table|thead|tbody|dl|dt|dd|blockquote|pre|figure)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m)
    .split("\n").map(line => line.replace(/[ \t ]+/g, " ").trim()).filter(Boolean).join("\n");
}

/** A page that shows (almost) nothing without JavaScript: an app shell, a bot wall or an empty page. */
export function looksEmpty(text: string, html: string | null): boolean {
  const visible = text.replace(/\s+/g, "").length;
  if (visible < 200) return true;
  if (html && visible < 1_500 && /id=["'](root|app|__next|__nuxt)["']|enable javascript|javascript is (required|disabled)|checking your browser|cf-challenge/i.test(html))
    return true;
  return false;
}

export async function fetchReference(rawUrl: string, options: FetchOptions = {}): Promise<FetchResult> {
  const limits = { ...FETCH_LIMITS, ...options.limits };
  const allow = options.allowAddress ?? isPublicAddress;
  const resolve = options.resolve ?? defaultResolver;
  const deadline = Date.now() + limits.timeoutMs;
  const fail = (reason: string): FetchResult => ({ ok: false, url: rawUrl, reason });
  let current = rawUrl;
  try {
    for (let hop = 0; ; hop++) {
      const problem = urlProblem(current, allow, options.allowPorts);
      if (problem) return fail(hop ? `redirected to a URL that is not allowed (${problem})` : problem);
      const res = await requestOnce(new URL(current), limits, resolve, allow, deadline);
      if (res.status >= 300 && res.status < 400) {
        if (!res.location) return fail(`redirect (HTTP ${res.status}) without a target`);
        if (hop >= limits.maxRedirects) return fail(`more than ${limits.maxRedirects} redirects`);
        current = new URL(res.location, current).toString();
        continue;
      }
      if (res.status !== 200) return fail(`the server answered HTTP ${res.status}`);
      const sha256 = createHash("sha256").update(res.body).digest("hex");
      const base = { ok: true as const, url: rawUrl, finalUrl: current, contentType: res.contentType.split(";")[0]!.trim(), sha256,
        fetchedAt: new Date().toISOString() };
      if (base.contentType === "application/pdf" || res.body.subarray(0, 5).toString("latin1") === "%PDF-") {
        // Use the statically registered extractor in bundled builds; fall back to path import for unbundled tsx scripts.
        const runExtract: PdfExtractor = registeredPdfExtractor ?? (async (b, mime) => {
          const extractorPath = "../../../utils/extractText.js";
          const mod = await import(extractorPath) as { extractText: PdfExtractor };
          return mod.extractText(b, mime);
        });
        const out = await runExtract(res.body, "application/pdf");
        if (looksEmpty(out.text, null)) return fail("the PDF has no readable text (it may be a scanned image); please upload it");
        return { ...base, contentType: "application/pdf", text: out.text, ...(out.pageBreaks ? { pageBreaks: out.pageBreaks } : {}),
          ...(out.links ? { links: out.links } : {}) };
      }
      if (base.contentType === "text/html" || base.contentType === "application/xhtml+xml") {
        const html = res.body.toString("utf8");
        const text = htmlToText(html);
        if (looksEmpty(text, html)) return fail("the page shows almost no text without JavaScript (or it is empty); please save it as a PDF and upload it");
        return { ...base, text };
      }
      if (base.contentType === "text/plain") {
        const text = res.body.toString("utf8");
        if (looksEmpty(text, null)) return fail("the file is empty");
        return { ...base, text };
      }
      return fail(`unsupported content type "${base.contentType || "unknown"}" (only PDF, HTML and plain text are read)`);
    }
  } catch (error) {
    return fail(String(error instanceof Error ? error.message : error).slice(0, 200));
  }
}
