import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

/** Why an endpoint was refused or a request failed, as shown to the project admin. */
export type WebhookFailureReason =
  | "invalid-url"
  | "blocked-address"
  | "dns-failure"
  | "timeout"
  | "connect-failed"
  | "tls-error"
  | "redirect-not-followed"
  | "http-error";

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type AddressResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const MAX_WEBHOOK_URL_LENGTH = 2048;

type Cidr4 = [base: number, bits: number];

const ip4 = (a: number, b: number, c: number, d: number): number =>
  ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;

// IPv4 ranges that are never a public endpoint.
const BLOCKED_V4: Cidr4[] = [
  [ip4(0, 0, 0, 0), 8], // "this" network, unspecified
  [ip4(10, 0, 0, 0), 8], // private
  [ip4(100, 64, 0, 0), 10], // carrier-grade NAT
  [ip4(127, 0, 0, 0), 8], // loopback
  [ip4(169, 254, 0, 0), 16], // link-local, including the cloud metadata address
  [ip4(172, 16, 0, 0), 12], // private
  [ip4(192, 0, 0, 0), 24], // protocol assignments
  [ip4(192, 0, 2, 0), 24], // documentation
  [ip4(192, 88, 99, 0), 24], // 6to4 relay
  [ip4(192, 168, 0, 0), 16], // private
  [ip4(198, 18, 0, 0), 15], // benchmarking
  [ip4(198, 51, 100, 0), 24], // documentation
  [ip4(203, 0, 113, 0), 24], // documentation
  [ip4(224, 0, 0, 0), 4], // multicast
  [ip4(240, 0, 0, 0), 4], // reserved and broadcast
];

function parseV4(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !(n >= 0 && n <= 255))) return null;
  return ip4(nums[0], nums[1], nums[2], nums[3]);
}

function v4Blocked(value: number): boolean {
  return BLOCKED_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) >>> 0 === (base & mask) >>> 0;
  });
}

/** The eight 16-bit groups of an IPv6 address, or null when it does not parse. */
function parseV6(address: string): number[] | null {
  let text = address;
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseV4(tail);
    if (v4 === null) return null;
    text = `${text.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === "") return [];
    const out: number[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0]);
  if (head === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const rest = toGroups(halves[1]);
  if (rest === null || head.length + rest.length > 7) return null;
  return [...head, ...new Array<number>(8 - head.length - rest.length).fill(0), ...rest];
}

function v6Blocked(g: number[]): boolean {
  // IPv4-mapped (::ffff:a.b.c.d): judge the embedded IPv4 address.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return v4Blocked(((g[6] << 16) | g[7]) >>> 0);
  }
  // Only global unicast 2000::/3 can be a public endpoint. That leaves out
  // loopback, unspecified, unique-local, link-local, multicast, NAT64 and
  // IPv4-compatible forms.
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) return true; // benchmarking
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true; // ORCHID
  if (g[0] === 0x2002) return true; // 6to4: embeds an IPv4 address
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return true; // documentation
  return false;
}

/** True when the address is not a public one. An address that does not parse counts as blocked. */
export function isBlockedAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    const v = parseV4(address);
    return v === null || v4Blocked(v);
  }
  if (kind === 6) {
    const g = parseV6(address);
    return g === null || v6Blocked(g);
  }
  return true;
}

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: WebhookFailureReason };

/**
 * The checks that need no network: https only, no credentials in the URL, a
 * sane length, and an IP-literal host must be a public address. The URL parser
 * normalises decimal, hex and octal spellings of an address first.
 */
export function checkWebhookUrl(raw: string): UrlCheck {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_WEBHOOK_URL_LENGTH) {
    return { ok: false, reason: "invalid-url" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid-url" };
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || !url.hostname) {
    return { ok: false, reason: "invalid-url" };
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0 && isBlockedAddress(host)) {
    return { ok: false, reason: "blocked-address" };
  }
  return { ok: true, url };
}

export const systemResolver: AddressResolver = async (hostname) => {
  const rows = await dnsLookup(hostname, { all: true, verbatim: true });
  return rows.map((r) => ({ address: r.address, family: r.family }));
};

export type ResolveResult =
  | { ok: true; addresses: ResolvedAddress[] }
  | { ok: false; reason: "blocked-address" | "dns-failure" };

/**
 * Resolve a hostname and refuse it unless every address is public. The caller
 * connects to exactly these addresses, so a DNS answer that changes after the
 * check cannot change where the request goes.
 */
export async function resolvePublicAddresses(
  hostname: string,
  resolve: AddressResolver = systemResolver,
  blocked: (address: string) => boolean = isBlockedAddress,
): Promise<ResolveResult> {
  let addresses: ResolvedAddress[];
  try {
    addresses = await resolve(hostname);
  } catch {
    return { ok: false, reason: "dns-failure" };
  }
  if (addresses.length === 0) return { ok: false, reason: "dns-failure" };
  if (addresses.some((a) => blocked(a.address))) {
    return { ok: false, reason: "blocked-address" };
  }
  return { ok: true, addresses };
}
