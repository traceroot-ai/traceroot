import { AsyncLocalStorage } from "node:async_hooks";
import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";

export class InvalidProviderUrlError extends Error {
  constructor() {
    super("Provider URL must not target local or private addresses");
    this.name = "InvalidProviderUrlError";
  }
}

// Block special-use IPv4 ranges; accept IPv6 only within global unicast and
// exclude its special-use transition, benchmarking and documentation ranges.
const blockedAddresses = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["168.63.129.16", 32], // Azure platform/WireServer, not a public model endpoint.
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blockedAddresses.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  blockedAddresses.addSubnet(network, prefix, "ipv6");
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");

const mappedIpv4 = new BlockList();
mappedIpv4.addSubnet("::ffff:0:0", 96, "ipv6");

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  return (
    !blockedAddresses.check(address, type) &&
    (family === 4 || globalUnicast.check(address, "ipv6") || mappedIpv4.check(address, "ipv6"))
  );
}

// Only private/loopback model services can be explicitly authorized by the operator.
const privateAddresses = new BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const)
  privateAddresses.addSubnet(network, prefix, "ipv4");
privateAddresses.addAddress("::1", "ipv6");
privateAddresses.addSubnet("fc00::", 7, "ipv6");
const metadataAddresses = new BlockList();
metadataAddresses.addAddress("fd00:ec2::254", "ipv6");
metadataAddresses.addAddress("fd20:ce::254", "ipv6");

function isAllowedPrivateEndpoint(url: URL): boolean {
  const address = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(address);
  if (!family) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  if (!privateAddresses.check(address, type) || metadataAddresses.check(address, type))
    return false;

  return (process.env.PROVIDER_ALLOWED_PRIVATE_ENDPOINTS ?? "").split(",").some((entry) => {
    try {
      const endpoint = new URL(entry.trim());
      return endpoint.origin === url.origin && endpoint.href === `${endpoint.origin}/`;
    } catch {
      return false;
    }
  });
}

/** Check literals synchronously; hostnames are checked again at the actual socket lookup. */
export function assertPublicProviderUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InvalidProviderUrlError();
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !["http:", "https:"].includes(url.protocol) ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    (isIP(hostname) && !isPublicAddress(hostname) && !isAllowedPrivateEndpoint(url))
  ) {
    throw new InvalidProviderUrlError();
  }
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      return callback(new InvalidProviderUrlError(), "");
    }
    if (options.all) return callback(null, addresses);
    const selected = addresses.find(({ family }) => !options.family || family === options.family);
    if (!selected) return callback(new InvalidProviderUrlError(), "");
    callback(null, selected.address, selected.family);
  });
};

// Guard every dispatch, including redirects and IP literals that skip DNS lookup.
const providerDispatcher = new Agent({ connect: { lookup: publicLookup } }).compose(
  (dispatch) => (options, handler) => {
    assertPublicProviderUrl(String(options.origin));
    return dispatch(options, handler);
  },
);
const providerScope = new AsyncLocalStorage<boolean>();
let installedDispatcher: Dispatcher | undefined;

/** Scope native SDK fetches without changing internal service or agent-tool requests. */
export function withProviderNetworkPolicy<T>(operation: () => T): T {
  const current = getGlobalDispatcher();
  if (current !== installedDispatcher) {
    installedDispatcher = current.compose(
      (dispatch) => (options, handler) =>
        providerScope.getStore()
          ? providerDispatcher.dispatch(options, handler)
          : dispatch(options, handler),
    );
    setGlobalDispatcher(installedDispatcher);
  }
  return providerScope.run(true, operation);
}

/**
 * Remove trailing slashes in one backward pass. `/\/+$/` backtracks quadratically when a long
 * run of slashes is followed by another character, and Base URLs can come from users.
 */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

/** Use the guarded transport without changing the caller's redirect or response behavior. */
export async function providerFetch(url: string, init: RequestInit): Promise<Response> {
  assertPublicProviderUrl(url);
  const options = { ...init, dispatcher: providerDispatcher };
  return fetch(url, options);
}
