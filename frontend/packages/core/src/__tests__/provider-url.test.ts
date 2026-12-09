import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LookupAddress, LookupOptions } from "node:dns";
import type { LookupFunction } from "node:net";

const network = vi.hoisted(() => ({
  dnsLookup: vi.fn(),
  socketLookup: undefined as LookupFunction | undefined,
  dispatcher: undefined as object | undefined,
}));
vi.mock("node:dns", () => ({ lookup: network.dnsLookup }));
vi.mock("undici", () => ({
  Agent: class {
    constructor(options: { connect: { lookup: LookupFunction } }) {
      network.socketLookup = options.connect.lookup;
      network.dispatcher = this;
    }
    compose() {
      return this;
    }
  },
}));

import {
  InvalidProviderUrlError,
  providerFetch,
  assertPublicProviderUrl,
  trimTrailingSlashes,
} from "../provider-url.ts";

const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", "");
  network.dnsLookup.mockReset();
  fetchMock.mockReset().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("assertPublicProviderUrl", () => {
  it.each([
    "https://proxy.example.com/v1/",
    "http://proxy.example.com:8080/custom/path?region=eu#fragment",
    "https://8.8.8.8:8443/v1?custom=1",
    "https://[2606:4700::1111]/v1",
    "https://[::ffff:8.8.8.8]/v1",
    "https://resource.openai.azure.com/arbitrary/path",
    "https://api.openai.com.attacker.example/v1",
  ])("preserves a public custom HTTP(S) URL (%s)", (url) => {
    expect(() => assertPublicProviderUrl(url)).not.toThrow();
    expect(network.dnsLookup).not.toHaveBeenCalled();
  });

  it.each([
    "http://198.51.100.99",
    "http://127.0.0.1:3000/#",
    "http://169.254.169.254/latest/meta-data",
    "http://168.63.129.16/?comp=versions",
    "file:///etc/passwd",
    "gopher://localhost/",
    "https://127.1/v1",
    "https://[::1]/v1",
    "https://[::ffff:127.0.0.1]/v1",
    "https://2130706433/v1",
    "http://0x7f000001/",
    "https://localhost./v1",
    "https://sub.localhost/v1",
    "https://public.example@localhost/v1",
    "not a url",
  ])("rejects a local, special-use or non-HTTP destination without network (%s)", (url) => {
    expect(() => assertPublicProviderUrl(url)).toThrow(InvalidProviderUrlError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(network.dnsLookup).not.toHaveBeenCalled();
  });
});

describe("deployment-authorized private IP endpoints", () => {
  it.each([
    "http://10.0.1.20:8000",
    "http://127.0.0.1:11434",
    "https://192.168.1.20",
    "http://[fd12:3456::1]:8000",
    "http://[::1]:11434",
    "http://[::ffff:10.0.1.20]:8000",
  ])("allows an explicitly authorized IP origin and its model paths (%s)", async (origin) => {
    vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", origin);
    await providerFetch(`${origin}/v1/models?version=1`, {});
    expect(fetchMock).toHaveBeenCalledWith(`${origin}/v1/models?version=1`, expect.any(Object));
    expect(network.dnsLookup).not.toHaveBeenCalled();
  });

  it("normalizes IP origins and default ports in a comma-separated deployment list", () => {
    vi.stubEnv(
      "PROVIDER_ALLOWED_PRIVATE_ENDPOINTS",
      " HTTP://10.0.1.20:80/ , http://[FD12:3456::1]:8000 ",
    );
    expect(() => assertPublicProviderUrl("http://10.0.1.20/v1")).not.toThrow();
    expect(() => assertPublicProviderUrl("http://[fd12:3456::1]:8000/v1")).not.toThrow();
  });

  it.each(["https://10.0.1.20:8000/v1", "http://10.0.1.20:8001/v1", "http://10.0.1.21:8000/v1"])(
    "does not authorize another scheme, port or IP (%s)",
    (url) => {
      vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", "http://10.0.1.20:8000");
      expect(() => assertPublicProviderUrl(url)).toThrow(InvalidProviderUrlError);
    },
  );

  it.each([
    "not a URL",
    "10.0.1.20:8000",
    "http://10.0.1.20:8000/v1",
    "http://10.0.1.20:8000?region=1",
    "http://10.0.1.20:8000#fragment",
    "http://10.0.1.20:8000/24",
    "http://*.internal:8000",
  ])("does not grant access for an invalid deployment entry (%s)", (entry) => {
    vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", entry);
    expect(() => assertPublicProviderUrl("http://10.0.1.20:8000/v1")).toThrow(
      InvalidProviderUrlError,
    );
  });

  it("does not grant access for credentials in a deployment entry", () => {
    const endpoint = new URL("http://10.0.1.20:8000");
    endpoint.username = "fixture-user";
    endpoint.password = "fixture-password";
    vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", endpoint.href);
    expect(() => assertPublicProviderUrl("http://10.0.1.20:8000/v1")).toThrow(
      InvalidProviderUrlError,
    );
  });

  it.each([
    "http://169.254.169.254",
    "http://168.63.129.16",
    "http://[fd00:ec2::254]",
    "http://[fd20:ce::254]",
    "http://[fe80::1]",
    "http://[::ffff:169.254.169.254]",
    "http://0.0.0.0",
    "http://[::]",
    "http://224.0.0.1",
    "http://[ff02::1]",
    "http://198.51.100.99",
  ])("never exempts metadata or other special-use targets (%s)", (origin) => {
    vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", origin);
    expect(() => assertPublicProviderUrl(`${origin}/secret`)).toThrow(InvalidProviderUrlError);
  });

  it("keeps DNS answers private even when their literal IP is authorized", async () => {
    vi.stubEnv(
      "PROVIDER_ALLOWED_PRIVATE_ENDPOINTS",
      "http://10.0.1.20:8000,http://model.internal:8000",
    );
    dnsAnswers([{ address: "10.0.1.20", family: 4 }]);
    await expect(lookupAddress()).rejects.toThrow(InvalidProviderUrlError);
  });
});

function lookupAddress(options: LookupOptions = { all: true }): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) => {
    network.socketLookup!("api.openai.com", options, (error, address, family) => {
      if (error) return reject(error);
      resolve(typeof address === "string" ? [{ address, family: family! }] : address);
    });
  });
}
function dnsAnswers(addresses: LookupAddress[]) {
  network.dnsLookup.mockImplementation((_hostname, _options, callback) =>
    callback(null, addresses),
  );
}

describe("providerFetch", () => {
  it("uses the secure dispatcher and preserves request options", async () => {
    await providerFetch("https://api.openai.com/v1/models", {
      redirect: "follow",
      headers: { Authorization: "Bearer SENTINEL" },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.openai.com/v1/models",
      expect.objectContaining({
        redirect: "follow",
        dispatcher: expect.any(Object),
        headers: { Authorization: "Bearer SENTINEL" },
      }),
    );
  });

  it.each([
    "http://127.0.0.1:3000/#",
    "https://127.0.0.1",
    "https://[::ffff:169.254.169.254]/",
    "file:///etc/passwd",
  ])("rejects a transport bypass without calling fetch (%s)", async (url) => {
    await expect(providerFetch(url, {})).rejects.toThrow(InvalidProviderUrlError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows custom public destinations with request query parameters", async () => {
    await providerFetch("https://custom.example:8443/openai/models?api-version=2024-10-21", {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "168.63.129.16",
    "172.16.0.1",
    "192.0.0.1",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.99",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
  ])("rejects a special-use IPv4 answer at connection time (%s)", async (address) => {
    dnsAnswers([{ address, family: 4 }]);
    await expect(lookupAddress()).rejects.toThrow(InvalidProviderUrlError);
  });

  it.each([
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:168.63.129.16",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "2001::1",
    "2001:db8::1",
    "2002::1",
    "3fff::1",
  ])("rejects a non-public IPv6 answer at connection time (%s)", async (address) => {
    dnsAnswers([{ address, family: 6 }]);
    await expect(lookupAddress()).rejects.toThrow(InvalidProviderUrlError);
  });

  it("returns public answers without allowing the socket to resolve the hostname again", async () => {
    const answers = [
      { address: "8.8.8.8", family: 4 },
      { address: "2606:4700::1111", family: 6 },
    ];
    dnsAnswers(answers);
    expect(await lookupAddress()).toEqual(answers);
    expect(await lookupAddress({ family: 6 })).toEqual([{ address: "2606:4700::1111", family: 6 }]);
    expect(network.dnsLookup).toHaveBeenCalledWith(
      "api.openai.com",
      { all: true },
      expect.any(Function),
    );
  });

  it("rejects a mixed public/private answer rather than selecting only its first address", async () => {
    dnsAnswers([
      { address: "8.8.8.8", family: 4 },
      { address: "::1", family: 6 },
    ]);
    await expect(lookupAddress()).rejects.toThrow(InvalidProviderUrlError);
  });

  it("checks fresh DNS answers when a later socket connection would rebind", async () => {
    dnsAnswers([{ address: "8.8.8.8", family: 4 }]);
    expect(await lookupAddress()).toEqual([{ address: "8.8.8.8", family: 4 }]);
    dnsAnswers([{ address: "127.0.0.1", family: 4 }]);
    const sendRequest = vi.fn();
    fetchMock.mockImplementation(async (_url, init) => {
      expect(init.dispatcher).toBe(network.dispatcher);
      await lookupAddress();
      sendRequest();
      return new Response("{}");
    });
    await expect(providerFetch("https://api.openai.com/v1/models", {})).rejects.toThrow(
      InvalidProviderUrlError,
    );
    expect(sendRequest).not.toHaveBeenCalled();
  });

  it("fails closed for empty DNS results and an unavailable requested family", async () => {
    dnsAnswers([]);
    await expect(lookupAddress()).rejects.toThrow(InvalidProviderUrlError);
    dnsAnswers([{ address: "8.8.8.8", family: 4 }]);
    await expect(lookupAddress({ family: 6 })).rejects.toThrow(InvalidProviderUrlError);
  });

  it("propagates DNS lookup failure without starting a request", async () => {
    network.dnsLookup.mockImplementation((_host, _opts, callback) =>
      callback(new Error("DNS unavailable")),
    );
    await expect(lookupAddress()).rejects.toThrow("DNS unavailable");
  });
});

describe("trimTrailingSlashes", () => {
  it.each([
    ["", ""],
    ["/", ""],
    ["///", ""],
    ["https://h.example/v1", "https://h.example/v1"],
    ["https://h.example/v1///", "https://h.example/v1"],
    ["https://h.example/a//b//", "https://h.example/a//b"],
    ["//x", "//x"],
  ])("trims %j to %j", (value, expected) => {
    expect(trimTrailingSlashes(value)).toBe(expected);
  });

  it("keeps everything before a long trailing run and leaves inner runs alone", () => {
    const run = "/".repeat(100_000);
    expect(trimTrailingSlashes(run)).toBe("");
    expect(trimTrailingSlashes(`x${run}`)).toBe("x");
    expect(trimTrailingSlashes(`${run}x`)).toBe(`${run}x`);
    expect(trimTrailingSlashes(`${run}x${run}`)).toBe(`${run}x`);
  });
});
