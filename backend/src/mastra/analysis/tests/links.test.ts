import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { collectLinks } from "../utils/build-document.js";
import { fetchReference, htmlToText, isPublicAddress, looksEmpty, urlProblem } from "../utils/fetch-reference.js";
import type { FetchResult, Resolver } from "../utils/fetch-reference.js";

const reasonOf = (r: FetchResult) => "reason" in r ? r.reason : "";

test("links: hidden PDF link annotations and URLs in the text, one entry per URL, web links only", () => {
  const text = "Terms at https://vendor.example.com/terms. Our list of sub-processors applies.\nContact privacy@vendor.example.com";
  const links = collectLinks(text, [0], [
    { url: "https://vendor.example.com/subprocessors.pdf", page: 6, anchorText: "list of sub-processors" },
    { url: "https://vendor.example.com/subprocessors.pdf", page: 8, anchorText: "Sub-processors" },
    { url: "https://vendor.example.com/terms", page: 1, anchorText: "terms" },
    { url: "mailto:privacy@vendor.example.com", page: 9, anchorText: "privacy" },
    { url: "https://aws.amazon.com/blogs/security/...dpr-ready/", page: 8, anchorText: "truncated" },
  ]);
  assert.deepEqual(links.map(l => [l.url, l.pages, l.source]), [
    ["https://vendor.example.com/subprocessors.pdf", [6, 8], "annotation"],
    ["https://vendor.example.com/terms", [1], "both"],
  ], "trailing full stop is not part of the URL; mailto and truncated URLs are dropped");
});

const BITRIX = "C:/Users/abhinav.yadav_randst/Downloads/DPA - 1 (2).pdf";
test("real PDF: the Bitrix DPA's sub-processor list exists only as a link annotation, and is found", { skip: !existsSync(BITRIX) }, async () => {
  const extractorPath = "../../../utils/extractText.js";
  const { extractText } = await import(extractorPath) as { extractText: (b: Buffer, mime: string) => Promise<any> };
  const out = await extractText(readFileSync(BITRIX), "application/pdf");
  const url = "https://www.bitrix24.eu/upload/DPA/Bitrix24_Infrastructure_and_Sub.pdf";
  assert.ok(!out.text.includes(url), "the URL is not printed in the text");
  const links = collectLinks(out.text, out.pageBreaks, out.links);
  const sub = links.find(l => l.url === url);
  assert.deepEqual(sub?.pages, [6, 8]);
  assert.equal(sub?.source, "annotation");
});

test("addresses: only the public internet is reachable", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
    "::1", "::", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "not-an-ip"])
    assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
});

test("URLs: web schemes on standard ports, no credentials, no private literals, no bare host names", () => {
  assert.equal(urlProblem("https://vendor.example.com/list.pdf"), null);
  assert.match(urlProblem("file:///etc/passwd")!, /scheme/);
  assert.match(urlProblem("ftp://vendor.example.com/x")!, /scheme/);
  assert.match(urlProblem("gopher://vendor.example.com/x")!, /scheme/);
  assert.match(urlProblem("https://user:pw@vendor.example.com/")!, /credentials/);
  assert.match(urlProblem("http://vendor.example.com:22/")!, /ports/);
  assert.match(urlProblem("http://169.254.169.254/latest/meta-data/")!, /private/);
  assert.match(urlProblem("http://[::1]/")!, /private/);
  assert.match(urlProblem("http://localhost/")!, /public domain/);
  assert.match(urlProblem("not a url")!, /valid/);
});

test("HTML is read as text; app shells and bot walls count as empty", () => {
  const html = "<html><head><title>x</title><script>var a=1</script></head><body><nav>Menu</nav><h1>Sub-processors</h1>" +
    "<table><tr><td>Amazon Web Services</td><td>Hosting</td><td>Germany</td></tr></table><p>Updated &amp; current&nbsp;list.</p></body></html>";
  const text = htmlToText(html);
  assert.match(text, /Sub-processors\nAmazon Web Services \| Hosting \| Germany \|\nUpdated & current list\./);
  assert.doesNotMatch(text, /var a|Menu/);
  assert.equal(looksEmpty("Loading…", '<div id="root"></div>'), true);
  assert.equal(looksEmpty("x".repeat(600), '<div id="__next"></div><noscript>enable JavaScript</noscript>'), true);
  assert.equal(looksEmpty("word ".repeat(400), "<p>...</p>"), false);
});

// ---- fetching from a local test server, with fake DNS ----
let server: http.Server;
let port = 0;
const LIST = `<html><body><h1>Sub-processors</h1>${"<p>Amazon Web Services EMEA SARL provides hosting in Frankfurt, Germany.</p>".repeat(8)}</body></html>`;
before(async () => {
  server = http.createServer((req, res) => {
    const route: Record<string, () => void> = {
      "/list": () => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(LIST); },
      "/hop": () => { res.writeHead(302, { location: "/list" }); res.end(); },
      "/to-metadata": () => { res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }); res.end(); },
      "/to-internal": () => { res.writeHead(302, { location: `http://intranet.example.test:${port}/list` }); res.end(); },
      "/loop": () => { res.writeHead(302, { location: "/loop" }); res.end(); },
      "/shell": () => { res.writeHead(200, { "content-type": "text/html" }); res.end('<html><body><div id="root"></div><script src="/app.js"></script></body></html>'); },
      "/big": () => { res.writeHead(200, { "content-type": "text/plain" }); res.end("x".repeat(50_000)); },
      "/image": () => { res.writeHead(200, { "content-type": "image/png" }); res.end(Buffer.alloc(500)); },
      "/missing": () => { res.writeHead(404); res.end(); },
      "/slow": () => { setTimeout(() => { res.writeHead(200, { "content-type": "text/plain" }); res.end("late"); }, 2_000); },
    };
    (route[req.url ?? ""] ?? route["/missing"]!)();
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
after(() => { server.closeAllConnections(); server.close(); });

/** vendor.example.test is "public" (it is our test server); intranet.example.test resolves to a private address. */
const resolve: Resolver = async host => host === "vendor.example.test" ? [{ address: "127.0.0.1", family: 4 }]
  : host === "intranet.example.test" ? [{ address: "10.0.0.5", family: 4 }] : [];
const testOptions = () => ({ resolve, allowAddress: (ip: string) => ip === "127.0.0.1" || isPublicAddress(ip), allowPorts: [String(port)] });
const at = (path: string, host = "vendor.example.test") => `http://${host}:${port}${path}`;

test("fetch: a page becomes a dated, hashed text snapshot; a redirect on the same site is followed", async () => {
  const result = await fetchReference(at("/hop"), testOptions());
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.finalUrl, at("/list"));
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
  assert.match(result.text, /Amazon Web Services EMEA SARL provides hosting in Frankfurt/);
  assert.ok(!Number.isNaN(Date.parse(result.fetchedAt)));
});

test("fetch: redirects to cloud metadata or to a name that resolves privately are refused", async () => {
  const metadata = await fetchReference(at("/to-metadata"), testOptions());
  assert.ok(!metadata.ok && /redirected to a URL that is not allowed/.test(reasonOf(metadata)), JSON.stringify(metadata));
  const internal = await fetchReference(at("/to-internal"), testOptions());
  assert.ok(!internal.ok && /private or reserved/.test(reasonOf(internal)), JSON.stringify(internal));
  const loop = await fetchReference(at("/loop"), testOptions());
  assert.ok(!loop.ok && /redirects/.test(reasonOf(loop)));
});

test("fetch: production rules refuse a name that resolves to loopback, even on an allowed port", async () => {
  const result = await fetchReference(at("/list"), { resolve, allowPorts: [String(port)] });
  assert.ok(!result.ok && /private or reserved/.test(reasonOf(result)), JSON.stringify(result));
});

test("fetch: app shells, oversize files, other file types, errors and slow servers fail cleanly", async () => {
  const shell = await fetchReference(at("/shell"), testOptions());
  assert.ok(!shell.ok && /JavaScript/.test(reasonOf(shell)), JSON.stringify(shell));
  const big = await fetchReference(at("/big"), { ...testOptions(), limits: { maxBytes: 10_000 } });
  assert.ok(!big.ok && /larger than/.test(reasonOf(big)), JSON.stringify(big));
  const image = await fetchReference(at("/image"), testOptions());
  assert.ok(!image.ok && /unsupported content type "image\/png"/.test(reasonOf(image)));
  const missing = await fetchReference(at("/missing"), testOptions());
  assert.ok(!missing.ok && /HTTP 404/.test(reasonOf(missing)));
  const slow = await fetchReference(at("/slow"), { ...testOptions(), limits: { timeoutMs: 300 } });
  assert.ok(!slow.ok && /no answer within/.test(reasonOf(slow)), JSON.stringify(slow));
});
