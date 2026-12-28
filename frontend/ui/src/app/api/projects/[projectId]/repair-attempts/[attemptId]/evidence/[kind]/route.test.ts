import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPAIR_EVIDENCE_KINDS, RepairEvidenceError } from "@traceroot/core/repair-attempts";
import { impersonationDenial } from "@/lib/support/policy";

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

import { GET, VIEWABLE_REPAIR_EVIDENCE } from "./route";

const OUTPUT_SHA = "a".repeat(64);
const ATTEMPT = {
  id: "att_1",
  projectId: "proj-1",
  state: "verifying",
  receipts: [
    { kind: "reproduction_output", sha256: OUTPUT_SHA, expired: false },
    { kind: "gate_output", sha256: "b".repeat(64), expired: true },
    { kind: "controller_transcript", sha256: "c".repeat(64), expired: false },
  ],
};

const call = (kind: string, attemptId = "att_1") =>
  GET({} as never, { params: Promise.resolve({ projectId: "proj-1", attemptId, kind }) });

function member(role: string, workspaceId = "ws-1") {
  auth.requireProjectAccess.mockResolvedValue({
    project: { id: "proj-1", workspaceId, name: "p" },
    membership: { workspaceId, userId: "user-1", role },
  });
}

beforeEach(() => {
  vi.unstubAllEnvs();
  auth.requireAuth.mockReset().mockResolvedValue({ user: { id: "user-1" } });
  member("VIEWER");
  core.getRepairAttempt.mockReset().mockResolvedValue(ATTEMPT);
  core.readRepairEvidence.mockReset().mockResolvedValue({
    bytes: new TextEncoder().encode("<script>alert(1)</script>\nFAIL refund-create\n"),
    sha256: OUTPUT_SHA,
  });
});

describe("GET /api/projects/[projectId]/repair-attempts/[attemptId]/evidence/[kind]", () => {
  it("serves a retained file as inert plain text, read at its receipt's digest", async () => {
    const res = await call("reproduction_output");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<script>alert(1)</script>\nFAIL refund-create\n");
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-disposition")).toBe(
      'inline; filename="att_1-reproduction-output.txt"',
    );
    expect(res.headers.get("x-evidence-sha256")).toBe(OUTPUT_SHA);
    expect(core.readRepairEvidence).toHaveBeenCalledWith({
      projectId: "proj-1",
      attemptId: "att_1",
      kind: "reproduction_output",
      sha256: OUTPUT_SHA,
    });
  });

  it("offers every kind but the manifest (read through the candidate) and the transcript", () => {
    expect(Object.keys(VIEWABLE_REPAIR_EVIDENCE).sort()).toEqual(
      REPAIR_EVIDENCE_KINDS.filter(
        (k) => k !== "candidate_manifest" && k !== "controller_transcript",
      ).sort(),
    );
  });

  it.each(["controller_transcript", "candidate_manifest", "toString", "__proto__", "nope"])(
    "answers 404 for %s, which is not viewable",
    async (kind) => {
      expect((await call(kind)).status).toBe(404);
      expect(core.readRepairEvidence).not.toHaveBeenCalled();
    },
  );

  it("answers 404 for a kind the attempt has not retained, and 410 for an expired one", async () => {
    expect((await call("verification_output")).status).toBe(404);
    const res = await call("gate_output");
    expect(res.status).toBe(410);
    expect((await res.json()).reason).toBe("evidence_expired");
    expect(core.readRepairEvidence).not.toHaveBeenCalled();
  });

  it("maps storage that dropped the object to 410, and an outage to 502", async () => {
    core.readRepairEvidence.mockRejectedValueOnce(new RepairEvidenceError(410, "gone"));
    expect((await call("reproduction_output")).status).toBe(410);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    core.readRepairEvidence.mockRejectedValueOnce(new Error("socket hang up"));
    expect((await call("reproduction_output")).status).toBe(502);
    quiet.mockRestore();
  });

  it("answers 409 evidence_mismatch for bytes that fail their digest, never 502", async () => {
    core.readRepairEvidence.mockRejectedValueOnce(
      new RepairEvidenceError(200, "evidence failed its integrity check"),
    );
    const res = await call("reproduction_output");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      reason: "evidence_mismatch",
      error: "The retained evidence no longer matches its recorded digest",
    });
  });

  it("refuses a demo viewer and an attempt outside the project", async () => {
    vi.stubEnv("DEMO_WORKSPACE_ID", "ws-demo");
    member("VIEWER", "ws-demo");
    expect((await call("reproduction_output")).status).toBe(403);
    member("VIEWER");
    core.getRepairAttempt.mockResolvedValue(null);
    expect((await call("reproduction_output")).status).toBe(404);
  });

  it("is a read the support policy lets staff make while impersonating", () => {
    const path = "/api/projects/p/repair-attempts/a1/evidence/gate_output";
    expect(impersonationDenial(path, "GET", "support")).toBeNull();
  });
});
