import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./main.js";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  classify,
  summarize,
  type Replay,
  type ReviewedDataset,
} from "./grading.js";
import {
  memberSession,
  normalizeHost,
  ReplayClient,
  type JsonRequest,
} from "./replay-client.js";
const read = <T>(file: string) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../detector-eval-fixtures/" + file, import.meta.url),
      ),
      "utf8",
    ),
  ) as T;
const dataset = read<ReviewedDataset>("reviewed-dataset.json");
const replay = read<Replay>("retained-replay.json");

test("reviewed confusion cells and denominators match the independent fixture", () => {
  assert.deepEqual(summarize(dataset, replay), read("expected-summary.json"));
});
test("unavailable/error, nonboolean labels and string decisions never become negatives", () => {
  assert.equal(classify(replay.cases[3], false), "tn");
  for (const expected of [null, 0, "false"])
    assert.throws(() => classify(replay.cases[3], expected));
  const malformed = structuredClone(replay.cases[3]);
  malformed.decision!.identified = "false" as unknown as boolean;
  assert.throws(() => classify(malformed, false));
  for (const entry of replay.cases.slice(4, 6))
    assert.throws(() => classify(entry, false));
});
test("zero judged denominator is null and unavailable remains in labeled coverage", () => {
  const result = summarize(
    { ...dataset, cases: [dataset.cases[4]] },
    { ...replay, cases: [replay.cases[4]] },
  );
  assert.equal(result.precision, null);
  assert.equal(result.recall, null);
  assert.equal(result.agreement, null);
  assert.equal(result.coverage, 0);
});
test("duplicate, missing and unrelated case identities are refused", () => {
  assert.throws(() =>
    summarize(dataset, {
      ...replay,
      cases: [...replay.cases, replay.cases[0]],
    }),
  );
  assert.throws(() =>
    summarize(dataset, { ...replay, cases: replay.cases.slice(1) }),
  );
});
test("saved credentials are opt-in, scoped to selected host and retain split auth host", () => {
  const store = JSON.stringify({
    version: 1,
    hosts: {
      "https://api.example.test": {
        session_token: "selected-session",
        auth_host: "https://auth.example.test",
      },
      "https://other.example.test": { session_token: "other-session" },
    },
  });
  assert.throws(() =>
    memberSession(
      "https://api.example.test",
      undefined,
      false,
      {},
      () => store,
    ),
  );
  assert.deepEqual(
    memberSession(
      "https://api.example.test/",
      undefined,
      true,
      {},
      () => store,
    ),
    { session: "selected-session", authHost: "https://auth.example.test" },
  );
  assert.throws(() =>
    memberSession(
      "https://unknown.example.test",
      undefined,
      true,
      {},
      () => store,
    ),
  );
  assert.throws(() =>
    memberSession(
      "https://api.example.test",
      "https://wrong.example.test",
      true,
      {},
      () => store,
    ),
  );
  assert.throws(() =>
    memberSession(
      "https://api.example.test",
      undefined,
      true,
      {},
      () => '{"version":2,"hosts":{}}',
    ),
  );
});
test("explicit environment session never inherits saved host and ingest keys are refused", () => {
  assert.deepEqual(
    memberSession("https://api.example.test", undefined, false, {
      TRACEROOT_TOKEN: "env-session",
    }),
    { session: "env-session", authHost: "https://api.example.test" },
  );
  assert.throws(() =>
    memberSession("https://api.example.test", undefined, true, {
      TRACEROOT_TOKEN: "tr-ingest",
    }),
  );
  for (const host of [
    "http://remote.example.test",
    "https://user:secret@example.test",
    "https://example.test/path",
  ])
    assert.throws(() => normalizeHost(host));
});
test("fresh session mints and refreshes while polling without a second execution", async () => {
  let now = 0;
  let polls = 0;
  const calls: { method: string; url: string }[] = [];
  const request: JsonRequest = async (method, url, headers, body) => {
    calls.push({ method, url });
    if (url.endsWith("/api/cli/token")) {
      assert.equal(headers.Authorization, "Bearer member-session");
      return { accessToken: "temporary-access", expiresIn: 120 };
    }
    assert.equal(headers.Authorization, "Bearer temporary-access");
    if (method === "POST") {
      assert.deepEqual(Object.keys(body!).sort(), [
        "dataset_version_id",
        "detector_id",
        "idempotency_key",
        "project_id",
      ]);
      return { replay_id: "one-replay" };
    }
    polls++;
    now = 61;
    return {
      replay_id: "one-replay",
      status: polls === 1 ? "running" : "completed",
      configuration_hash: "pinned",
      dataset_version_id: "version",
      detector_id: "detector",
      cases: [],
      next_cursor: null,
    };
  };
  const client = new ReplayClient(
    "https://api.example.test",
    "https://auth.example.test",
    "member-session",
    request,
    () => now,
    async (seconds) => {
      now += seconds;
    },
  );
  assert.equal(
    await client.submit("project", "detector", "version", "stable-key"),
    "one-replay",
  );
  assert.equal(
    (await client.poll("one-replay", "project")).status,
    "completed",
  );
  assert.equal(
    calls.filter((c) => c.method === "POST" && !c.url.endsWith("/token"))
      .length,
    1,
  );
  assert.equal(calls.filter((c) => c.url.endsWith("/token")).length, 2);
});
test("provenance change and revoked session cannot trigger an execution", async () => {
  const calls: string[] = [];
  const request: JsonRequest = async (method, url) => {
    calls.push(method + " " + url);
    if (url.endsWith("/token"))
      return { accessToken: "access", expiresIn: 600 };
    return {
      replay_id: "replay",
      status: "completed",
      configuration_hash: url.includes("cursor=") ? "changed" : "original",
      dataset_version_id: "v",
      detector_id: "d",
      cases: [],
      next_cursor: url.includes("cursor=") ? null : "next",
    };
  };
  await assert.rejects(
    new ReplayClient(
      "https://api.example.test",
      "https://auth.example.test",
      "session",
      request,
    ).poll("replay", "project"),
    /provenance/,
  );
  assert.equal(
    calls.filter((c) => c.startsWith("POST ") && !c.endsWith("/token")).length,
    0,
  );
  const revoked: JsonRequest = async () => {
    throw new Error(
      "Member access denied; run traceroot login and resume this replay",
    );
  };
  await assert.rejects(
    new ReplayClient(
      "https://api.example.test",
      "https://auth.example.test",
      "session",
      revoked,
    ).poll("replay", "project"),
    /resume/,
  );
});

test("default fixture stays offline with a reporting key in the environment", async () => {
  const output = mkdtempSync(join(tmpdir(), "detector-eval-offline-"));
  const originalConnect = Socket.prototype.connect;
  const originalFetch = globalThis.fetch;
  const oldKey = process.env.TRACEROOT_API_KEY;
  const oldHost = process.env.TRACEROOT_HOST_URL;
  let attempts = 0;
  const refuseNetwork = () => {
    attempts++;
    throw new Error("Offline fixture attempted network");
  };
  Socket.prototype.connect = refuseNetwork as Socket["connect"];
  globalThis.fetch = refuseNetwork as typeof fetch;
  process.env.TRACEROOT_API_KEY = "tr-synthetic-never-send";
  process.env.TRACEROOT_HOST_URL = "http://127.0.0.1:9";
  try {
    await main(["--out-dir", output]);
    assert.equal(attempts, 0);
    const result = JSON.parse(
      readFileSync(join(output, "eval-run.json"), "utf8"),
    );
    assert.equal(result.run_id, null);
    assert.equal(result.counts.case_count, 7);
  } finally {
    Socket.prototype.connect = originalConnect;
    globalThis.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.TRACEROOT_API_KEY;
    else process.env.TRACEROOT_API_KEY = oldKey;
    if (oldHost === undefined) delete process.env.TRACEROOT_HOST_URL;
    else process.env.TRACEROOT_HOST_URL = oldHost;
    rmSync(output, { recursive: true });
  }
});
