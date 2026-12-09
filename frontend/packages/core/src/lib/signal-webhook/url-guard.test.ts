import { describe, expect, it } from "vitest";
import { checkWebhookUrl, isBlockedAddress, resolvePublicAddresses } from "./url-guard.ts";

describe("checkWebhookUrl (syntax and literal hosts)", () => {
  it("accepts a public https url", () => {
    const r = checkWebhookUrl("https://hooks.example.com/in?x=1");
    expect(r.ok).toBe(true);
  });

  it.each([
    ["http scheme", "http://hooks.example.com/in", "invalid-url"],
    ["other scheme", "ftp://hooks.example.com/in", "invalid-url"],
    ["userinfo", "https://user:pw@hooks.example.com/in", "invalid-url"],
    ["not a url", "hooks.example.com", "invalid-url"],
    ["empty", "", "invalid-url"],
    ["too long", "https://example.com/" + "a".repeat(2100), "invalid-url"],
    ["loopback v4", "https://127.0.0.1/in", "blocked-address"],
    ["loopback name form", "https://127.1/in", "blocked-address"],
    ["loopback v6", "https://[::1]/in", "blocked-address"],
    ["private 10/8", "https://10.1.2.3/in", "blocked-address"],
    ["private 172.16/12", "https://172.16.0.1/in", "blocked-address"],
    ["private 192.168/16", "https://192.168.1.1/in", "blocked-address"],
    ["metadata", "https://169.254.169.254/latest/meta-data", "blocked-address"],
    ["cgnat", "https://100.64.0.1/in", "blocked-address"],
    ["decimal spelling of 127.0.0.1", "https://2130706433/in", "blocked-address"],
    ["hex spelling of 127.0.0.1", "https://0x7f000001/in", "blocked-address"],
    ["octal spelling of 127.0.0.1", "https://0177.0.0.1/in", "blocked-address"],
    ["v4-mapped v6 loopback", "https://[::ffff:127.0.0.1]/in", "blocked-address"],
    ["v4-mapped v6 metadata", "https://[::ffff:169.254.169.254]/in", "blocked-address"],
    ["unique-local v6", "https://[fd00::1]/in", "blocked-address"],
    ["link-local v6", "https://[fe80::1]/in", "blocked-address"],
    ["unspecified", "https://0.0.0.0/in", "blocked-address"],
  ])("rejects %s", (_name, url, reason) => {
    const r = checkWebhookUrl(url);
    expect(r).toEqual({ ok: false, reason });
  });

  it("accepts a public ip literal", () => {
    expect(checkWebhookUrl("https://93.184.216.34/in").ok).toBe(true);
  });
});

describe("isBlockedAddress", () => {
  it.each([
    "0.0.0.0",
    "127.0.0.1",
    "10.0.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "169.254.169.254",
    "100.127.255.255",
    "192.0.0.1",
    "198.18.0.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:10.0.0.1",
    "::ffff:a00:1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001:db8::1",
    "2001:2::1",
  ])("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each(["93.184.216.34", "8.8.8.8", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946"])(
    "allows %s",
    (ip) => expect(isBlockedAddress(ip)).toBe(false),
  );

  it("blocks anything it cannot parse", () => {
    expect(isBlockedAddress("not-an-ip")).toBe(true);
  });
});

describe("resolvePublicAddresses", () => {
  const pub = [{ address: "93.184.216.34", family: 4 }];

  it("returns the addresses of a public host", async () => {
    const r = await resolvePublicAddresses("hooks.example.com", async () => pub);
    expect(r).toEqual({ ok: true, addresses: pub });
  });

  it("refuses a hostname that resolves to a private address", async () => {
    const r = await resolvePublicAddresses("evil.example.com", async () => [
      { address: "10.0.0.5", family: 4 },
    ]);
    expect(r).toEqual({ ok: false, reason: "blocked-address" });
  });

  it("refuses when any one of several addresses is blocked", async () => {
    const r = await resolvePublicAddresses("mixed.example.com", async () => [
      ...pub,
      { address: "169.254.169.254", family: 4 },
    ]);
    expect(r).toEqual({ ok: false, reason: "blocked-address" });
  });

  it("refuses a v6 answer that embeds a private v4 address", async () => {
    const r = await resolvePublicAddresses("six.example.com", async () => [
      { address: "::ffff:7f00:1", family: 6 },
    ]);
    expect(r).toEqual({ ok: false, reason: "blocked-address" });
  });

  it("reports a failed or empty lookup as dns-failure", async () => {
    expect(
      await resolvePublicAddresses("nx.example.com", async () => {
        throw Object.assign(new Error("x"), { code: "ENOTFOUND" });
      }),
    ).toEqual({ ok: false, reason: "dns-failure" });
    expect(await resolvePublicAddresses("nx.example.com", async () => [])).toEqual({
      ok: false,
      reason: "dns-failure",
    });
  });
});
