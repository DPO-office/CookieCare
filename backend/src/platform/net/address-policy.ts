import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP } from "node:net";

/**
 * Which network addresses outbound requests may reach. Shared by every feature that fetches a URL it did not choose
 * itself (a document's links, MCP servers and their OAuth metadata), so the rules live in one place.
 */
export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;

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

export const defaultResolver: Resolver = host => new Promise((resolve, reject) =>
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

