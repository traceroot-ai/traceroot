import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it as test } from "vitest";
import { createSignalWebhookSender, sendSignalWebhook } from "./send.ts";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER } from "./sign.ts";
import { verifyWebhookSignature } from "./test-helpers.ts";

// These tests run a REAL local TLS server (a self-signed certificate made with
// openssl). Because the production guard refuses loopback, the sender is built
// with an injected resolver and address policy; the policy is only relaxed
// here, in the transport tests. The guard itself is covered in url-guard.test.ts
// and in the "default policy" block below.
//
// Without openssl on the PATH there is no certificate to serve, so the tests
// that need the server are skipped rather than failed; a Windows checkout
// rarely has it. The literal-address refusals never connect, so they run as
// `test` regardless.
const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const it = test.skipIf(!hasOpenssl);

let dir: string;
let cert: string;
let server: Server;
let port: number;
let hits: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[];
let respond: (res: import("node:http").ServerResponse) => void;

const SECRET = "trwhsec_" + "7".repeat(64);
const allowAll = () => false;
const toLocal = async () => [{ address: "127.0.0.1", family: 4 }];

beforeAll(async () => {
  if (!hasOpenssl) return;
  dir = mkdtempSync(join(tmpdir(), "wh-test-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      join(dir, "k.pem"),
      "-out",
      join(dir, "c.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=hooks.test",
      "-addext",
      "subjectAltName=DNS:hooks.test",
    ],
    { stdio: "ignore" },
  );
  cert = readFileSync(join(dir, "c.pem"), "utf8");
  server = createServer({ key: readFileSync(join(dir, "k.pem")), cert }, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ url: req.url ?? "", headers: req.headers, body });
      respond(res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  if (!hasOpenssl) return;
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  hits = [];
  respond = (res) => res.writeHead(200).end("ok");
});

const sender = (over: Parameters<typeof createSignalWebhookSender>[0] = {}) =>
  createSignalWebhookSender({
    resolve: toLocal,
    isBlocked: allowAll,
    ca: cert,
    timeoutMs: 1500,
    ...over,
  });
const url = () => `https://hooks.test:${port}/in`;

describe("signed delivery over real TLS", () => {
  it("posts the exact body with headers a receiver can verify", async () => {
    const body = JSON.stringify({ type: "signals.digest", signals: [] });
    const r = await sender()({ url: url(), secret: SECRET, body });
    expect(r).toMatchObject({ ok: true, status: 200 });
    expect(hits).toHaveLength(1);
    const h = hits[0];
    expect(h.body).toBe(body);
    expect(h.headers["content-type"]).toBe("application/json");
    expect(h.headers["user-agent"]).toBe("TraceRoot-Webhook/1");
    expect(
      verifyWebhookSignature({
        secret: SECRET,
        body: h.body,
        signature: String(h.headers[SIGNATURE_HEADER.toLowerCase()]),
        timestamp: String(h.headers[TIMESTAMP_HEADER.toLowerCase()]),
      }),
    ).toEqual({ ok: true });
  });

  it("never puts the secret or the url in its result", async () => {
    const r = await sender()({ url: url(), secret: SECRET, body: "{}" });
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(JSON.stringify(r)).not.toContain("hooks.test");
  });

  it("reports a non-2xx status without retrying", async () => {
    respond = (res) => res.writeHead(500).end("boom");
    const r = await sender()({ url: url(), secret: SECRET, body: "{}" });
    expect(r).toMatchObject({ ok: false, status: 500, reason: "http-error" });
    expect(hits).toHaveLength(1);
  });

  it("does not follow a redirect", async () => {
    respond = (res) =>
      res.writeHead(302, { Location: `https://hooks.test:${port}/elsewhere` }).end();
    const r = await sender()({ url: url(), secret: SECRET, body: "{}" });
    expect(r).toMatchObject({ ok: false, status: 302, reason: "redirect-not-followed" });
    expect(hits.map((h) => h.url)).toEqual(["/in"]);
  });

  it("times out on a receiver that never answers", async () => {
    respond = () => undefined;
    const r = await sender({ timeoutMs: 200 })({ url: url(), secret: SECRET, body: "{}" });
    expect(r).toMatchObject({ ok: false, reason: "timeout" });
    expect(r.durationMs).toBeLessThan(1500);
  });

  it("counts name resolution against the same time limit", async () => {
    const r = await sender({
      resolve: () => new Promise(() => undefined), // a resolver that never answers
      timeoutMs: 200,
    })({ url: url(), secret: SECRET, body: "{}" });
    expect(r).toMatchObject({ ok: false, reason: "timeout" });
    expect(r.durationMs).toBeLessThan(1500);
  });

  it("honours a tighter per-request limit but never a looser one", async () => {
    respond = () => undefined;
    const tight = await sender({ timeoutMs: 1500 })({
      url: url(),
      secret: SECRET,
      body: "{}",
      timeoutMs: 150,
    });
    expect(tight).toMatchObject({ ok: false, reason: "timeout" });
    expect(tight.durationMs).toBeLessThan(1000);
    const loose = await sender({ timeoutMs: 200 })({
      url: url(),
      secret: SECRET,
      body: "{}",
      timeoutMs: 60_000,
    });
    expect(loose).toMatchObject({ ok: false, reason: "timeout" });
    expect(loose.durationMs).toBeLessThan(1000);
  });

  it("reports an unreachable host", async () => {
    const r = await sender()({ url: "https://hooks.test:1/in", secret: SECRET, body: "{}" });
    expect(r).toMatchObject({ ok: false, reason: "connect-failed" });
  });

  it("rejects a certificate it does not trust", async () => {
    const r = await createSignalWebhookSender({
      resolve: toLocal,
      isBlocked: allowAll,
      timeoutMs: 1500,
    })({
      url: url(),
      secret: SECRET,
      body: "{}",
    });
    expect(r).toMatchObject({ ok: false, reason: "tls-error" });
  });

  it("connects only to the addresses it checked (resolves once)", async () => {
    let calls = 0;
    const r = await sender({
      resolve: async () => {
        calls += 1;
        if (calls > 1) throw new Error("second lookup must not happen");
        return [{ address: "127.0.0.1", family: 4 }];
      },
    })({ url: url(), secret: SECRET, body: "{}" });
    expect(r.ok).toBe(true);
    expect(calls).toBe(1);
  });
});

describe("default policy (no relaxation)", () => {
  // Needs the server: "sends nothing" is read off its hits.
  it("refuses a hostname that resolves to loopback and sends nothing", async () => {
    const r = await createSignalWebhookSender({ resolve: toLocal, ca: cert })({
      url: url(),
      secret: SECRET,
      body: "{}",
    });
    expect(r).toMatchObject({ ok: false, reason: "blocked-address" });
    expect(hits).toHaveLength(0);
  });

  test.each([
    ["http scheme", "http://hooks.test/in", "invalid-url"],
    ["loopback literal", `https://127.0.0.1:${0}/in`, "blocked-address"],
    ["metadata literal", "https://169.254.169.254/latest", "blocked-address"],
    ["private literal", "https://10.0.0.8/in", "blocked-address"],
  ])("refuses %s before any network", async (_n, u, reason) => {
    const r = await sendSignalWebhook({ url: u, secret: SECRET, body: "{}" });
    expect(r).toMatchObject({ ok: false, reason });
    expect(r.status).toBeUndefined();
  });
});
