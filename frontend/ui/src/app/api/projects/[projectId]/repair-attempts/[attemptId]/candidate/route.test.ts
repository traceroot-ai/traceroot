import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCandidateManifest,
  candidateDiff,
  candidateManifestBytes,
  repairInputFromCheck,
  repairInputSha256,
  RepairEvidenceError,
} from "@traceroot/core/repair-attempts";
import { impersonationDenial } from "@/lib/support/policy";
import { BASE_SHA, readyCheck } from "@/lib/repairs/__tests__/fixtures";

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("next/server", () => ({ NextRequest: class {} }));

const core = vi.hoisted(() => ({
  getRepairAttempt: vi.fn(),
  readRepairEvidence: vi.fn(),
  prisma: { marker: "prisma" },
}));
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: core.prisma,
}));
vi.mock("@traceroot/core/repair-attempts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core/repair-attempts")>()),
  getRepairAttempt: core.getRepairAttempt,
  readRepairEvidence: core.readRepairEvidence,
}));
const auth = vi.hoisted(() => ({ requireAuth: vi.fn(), requireProjectAccess: vi.fn() }));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: auth.requireAuth,
  requireProjectAccess: auth.requireProjectAccess,
  errorResponse: (error: string, status: number) => Response.json({ error }, { status }),
  successResponse: (data: unknown, status = 200) => Response.json(data, { status }),
}));

import { GET } from "./route";

const enc = (text: string) => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const SEAL = "e".repeat(64);

const INPUT = repairInputFromCheck({
  source: { traceId: "trace_1", spanId: null, findingId: null, signalId: null },
  check: readyCheck(),
  originalCase: { id: "case_1", input: { q: "refund" }, expected: { tool: "refunds.create" } },
} as never);
const INPUT_SHA = repairInputSha256(INPUT);

const captured = [
  {
    path: "src/router.ts",
    base: enc("route(order);\nreturn refunds.lookup(order);\n"),
    candidate: enc("route(order);\nreturn refunds.create(order);\n"),
  },
  { path: "src/rules.ts", base: null, candidate: enc("export const rule = 1;\n") },
];
const MANIFEST = buildCandidateManifest({
  baseSha: BASE_SHA,
  inputSha256: INPUT_SHA,
  sourceRoots: ["src"],
  files: captured,
});
const MANIFEST_BYTES = candidateManifestBytes(MANIFEST);
const DIFF = candidateDiff(MANIFEST, (p) => captured.find((f) => f.path === p)?.base ?? null);
const DIFF_BYTES = enc(DIFF);

function attempt(overrides: Record<string, unknown> = {}) {
  return {
    id: "att_1",
    projectId: "proj-1",
    state: "awaiting_approval",
    inputSha256: INPUT_SHA,
    input: INPUT,
    evidenceExpired: false,
    receipts: [
      { kind: "candidate_manifest", sha256: sha(MANIFEST_BYTES), expired: false },
      { kind: "candidate_diff", sha256: sha(DIFF_BYTES), expired: false },
    ],
    verification: {
      baseSha: BASE_SHA,
      inputSha256: INPUT_SHA,
      manifest: { sha256: sha(MANIFEST_BYTES), sizeBytes: MANIFEST_BYTES.byteLength },
      seal: SEAL,
    },
    ...overrides,
  };
}

let stored: Record<string, Uint8Array>;

function call(attemptId = "att_1") {
  return GET({} as never, { params: Promise.resolve({ projectId: "proj-1", attemptId }) });
}
function member(role: string, workspaceId = "ws-1") {
  auth.requireProjectAccess.mockResolvedValue({
    project: { id: "proj-1", workspaceId, name: "p" },
    membership: { workspaceId, userId: "user-1", role },
  });
}

beforeEach(() => {
  vi.unstubAllEnvs();
  auth.requireAuth.mockReset().mockResolvedValue({ user: { id: "user-1" } });
  auth.requireProjectAccess.mockReset();
  member("VIEWER");
  stored = { candidate_manifest: MANIFEST_BYTES, candidate_diff: DIFF_BYTES };
  core.getRepairAttempt.mockReset().mockResolvedValue(attempt());
  core.readRepairEvidence.mockReset().mockImplementation(async ({ kind }) => ({
    bytes: stored[kind],
    sha256: sha(stored[kind]),
  }));
});

describe("GET /api/projects/[projectId]/repair-attempts/[attemptId]/candidate", () => {
  it("serves the checked diff file by file with the seal it was read for, to any member", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.json();
    expect(body).toMatchObject({
      seal: SEAL,
      manifestSha256: sha(MANIFEST_BYTES),
      diffSha256: sha(DIFF_BYTES),
      baseSha: BASE_SHA,
    });
    expect(body.files.map((f: { path: string; change: string }) => [f.path, f.change])).toEqual([
      ["src/router.ts", "modified"],
      ["src/rules.ts", "added"],
    ]);
    expect(body.files.map((f: { diff: string }) => f.diff).join("")).toBe(DIFF);
    // Each object is read at the digest its record names, never "the latest".
    expect(core.readRepairEvidence).toHaveBeenCalledWith({
      projectId: "proj-1",
      attemptId: "att_1",
      kind: "candidate_manifest",
      sha256: sha(MANIFEST_BYTES),
    });
    expect(core.readRepairEvidence).toHaveBeenCalledWith({
      projectId: "proj-1",
      attemptId: "att_1",
      kind: "candidate_diff",
      sha256: sha(DIFF_BYTES),
    });
    expect(auth.requireProjectAccess).toHaveBeenCalledWith("user-1", "proj-1", undefined);
  });

  it("serves a published attempt's candidate too, and does not consult the rollout switch", async () => {
    vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", "false");
    core.getRepairAttempt.mockResolvedValue(attempt({ state: "published" }));
    expect((await call()).status).toBe(200);
  });

  it("refuses a demo viewer, an invalid id and another project's attempt", async () => {
    vi.stubEnv("DEMO_WORKSPACE_ID", "ws-demo");
    member("MEMBER", "ws-demo");
    expect((await call()).status).toBe(403);
    member("VIEWER");
    expect((await call("../x")).status).toBe(400);
    core.getRepairAttempt.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
    expect(core.readRepairEvidence).not.toHaveBeenCalled();
  });

  it.each([
    ["no verified candidate", { verification: null }],
    ["no input it can read", { input: null }],
    [
      "no retained diff",
      { receipts: [{ kind: "candidate_manifest", sha256: "a".repeat(64), expired: false }] },
    ],
    [
      "an expired diff",
      { receipts: [{ kind: "candidate_diff", sha256: "a".repeat(64), expired: true }] },
    ],
  ])("answers 409 no_verified_candidate for an attempt with %s", async (_label, overrides) => {
    core.getRepairAttempt.mockResolvedValue(attempt(overrides));
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("no_verified_candidate");
  });

  it("answers 410 for an attempt whose evidence expired, and for storage that dropped it", async () => {
    core.getRepairAttempt.mockResolvedValue(attempt({ evidenceExpired: true }));
    expect((await call()).status).toBe(410);
    core.getRepairAttempt.mockResolvedValue(attempt());
    core.readRepairEvidence.mockRejectedValueOnce(new RepairEvidenceError(410, "expired"));
    const res = await call();
    expect(res.status).toBe(410);
    expect((await res.json()).reason).toBe("evidence_expired");
  });

  it("answers 409 for evidence not retained as recorded, and 502 for a storage outage", async () => {
    core.readRepairEvidence.mockRejectedValueOnce(new RepairEvidenceError(409, "digest"));
    expect(await (await call()).json()).toMatchObject({ reason: "evidence_missing" });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    core.readRepairEvidence.mockRejectedValueOnce(new RepairEvidenceError(503, "down"));
    const res = await call();
    expect(res.status).toBe(502);
    expect((await res.json()).reason).toBe("evidence_unavailable");
    quiet.mockRestore();
  });

  it("refuses a diff that does not show the verified candidate's bytes", async () => {
    stored.candidate_diff = enc(DIFF.replace("refunds.create", "refunds.delete"));
    core.getRepairAttempt.mockResolvedValue(
      attempt({
        receipts: [{ kind: "candidate_diff", sha256: sha(stored.candidate_diff), expired: false }],
      }),
    );
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: "diff_mismatch", path: "src/router.ts" });
  });

  it("refuses a diff that leaves out a hunk of the verified change", async () => {
    const base = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const next = base
      .replace("line 5\n", "line 5\nleak(order);\n")
      .replace("line 50\n", "fix();\n");
    const files = [{ path: "src/router.ts", base: enc(base), candidate: enc(next) }];
    const manifest = buildCandidateManifest({
      baseSha: BASE_SHA,
      inputSha256: INPUT_SHA,
      sourceRoots: ["src"],
      files,
    });
    const [header, , second] = candidateDiff(manifest, () => enc(base)).split(/(?=^@@ )/m);
    stored.candidate_manifest = candidateManifestBytes(manifest);
    stored.candidate_diff = enc(header + second);
    const manifestSha = sha(stored.candidate_manifest);
    core.getRepairAttempt.mockResolvedValue(
      attempt({
        receipts: [
          { kind: "candidate_manifest", sha256: manifestSha, expired: false },
          { kind: "candidate_diff", sha256: sha(stored.candidate_diff), expired: false },
        ],
        verification: {
          baseSha: BASE_SHA,
          inputSha256: INPUT_SHA,
          manifest: { sha256: manifestSha, sizeBytes: stored.candidate_manifest.byteLength },
          seal: SEAL,
        },
      }),
    );
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: "diff_mismatch", path: "src/router.ts" });
  });

  it("answers 409 evidence_mismatch, not an outage, for bytes that fail their digest", async () => {
    core.readRepairEvidence.mockRejectedValueOnce(
      new RepairEvidenceError(200, "evidence failed its integrity check"),
    );
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("evidence_mismatch");
  });

  it("refuses a manifest that is not the verified candidate", async () => {
    const other = buildCandidateManifest({
      baseSha: "9".repeat(40),
      inputSha256: INPUT_SHA,
      sourceRoots: ["src"],
      files: captured,
    });
    stored.candidate_manifest = candidateManifestBytes(other);
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("candidate_invalid");
  });

  it("is a read the support policy lets staff make while impersonating", () => {
    const path = "/api/projects/p/repair-attempts/a1/candidate";
    expect(impersonationDenial(path, "GET", "support")).toBeNull();
    expect(impersonationDenial(path, "POST", "admin")).not.toBeNull();
  });
});
