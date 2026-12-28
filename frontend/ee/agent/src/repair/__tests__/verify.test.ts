/**
 * Fresh verification end to end on the host: the fixture repository, offline
 * `npm ci`, a new host-shell sandbox per runtime, and a stand-in for the
 * gate-capable CLI that runs every case through the adapter in the sandbox.
 * The reproduction runs first, as it does for a real attempt, so the
 * verifier's install is compared with the one the reproduction retained.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCandidateManifest,
  candidateManifestBytes,
  judgeRepairVerification,
  originalCaseJsonl,
  parseOriginalCaseJsonl,
  repairInputFromCheck,
  repairInputSha256,
  repairVerificationSeal,
  type RepairAttemptInputV1,
} from "@traceroot/core/repair-attempts";
import { reproduceRepairAttempt } from "../reproduce.js";
import { checkRepairStart } from "../start-check.js";
import { verifyRepairCandidate, type VerifyDeps } from "../verify.js";
import { runRepairVerification } from "../verify-attempt.js";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  cacheReady,
  HOST_NODE,
  hostFixture,
  MemoryEvidence,
  OfflineExecutor,
  ORIGINAL,
  REQUIRED,
  SECRETS,
  seedCache,
} from "./attempt-fixtures.js";
import {
  BRANCH,
  fakeGithub,
  fixtureText,
  OWNER,
  REPO,
  REPOSITORY_ID,
  TOKEN,
  type FakeGithub,
} from "./fake-github.js";
import { gateToolchain, type GateScenario } from "./gate-toolchain.js";
import { hostNpmMajor, timeoutShim } from "./runtime-fixtures.js";

const ROUTER = fixtureText("src/router.mjs");
const FIXED = ROUTER.replace('tool: "refunds.lookup"', 'tool: "refunds.create"');
/** Fixes the original case and breaks a healthy one. */
const REGRESSING = FIXED.replace('tool: "faq.search"', 'tool: "faq.lookup"');
/** Changes nothing that matters. */
const COSMETIC = ROUTER.replace("// Picks the tool", "// Chooses the tool");
const GATE = { cli: "0.10.0", sdk: "0.8.3" };

let root: string;
let evidence: MemoryEvidence;
let sandboxes: OfflineExecutor[];

beforeAll(() => {
  if (REQUIRED && !cacheReady)
    throw new Error("REPAIR_TOOLCHAIN_TESTS=1 but the npm cache is missing");
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-verify-"));
  evidence = new MemoryEvidence();
  sandboxes = [];
  for (const [name, value] of Object.entries(SECRETS)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function deps(github: FakeGithub, scenario: GateScenario = {}): VerifyDeps {
  const scratch = join(root, "scratch");
  seedCache(scratch);
  const shim = timeoutShim(root);
  return {
    check: {
      tokens: github.tokens,
      fetch: github.fetch,
      sandboxNode: HOST_NODE,
      npmMajor: hostNpmMajor,
    },
    runtime: {
      source: { fetch: github.fetch, token: async () => TOKEN },
      env: {
        SANDBOX_PROVIDER: "docker",
        REPAIR_DEPLOYMENT_ID: "repair-verify-test",
        REPAIR_FIXTURE_REPOSITORY_IDS: String(REPOSITORY_ID),
      },
      toolchainDir: gateToolchain(root, scenario),
      scratchDir: scratch,
      profile: { nodeVersion: HOST_NODE, npmMajor: hostNpmMajor },
      // A new sandbox every time: nothing carries over from one runtime to the next.
      createExecutor: () => {
        const sandbox = new OfflineExecutor({
          workspace: join(root, `sandbox-${sandboxes.length}`),
          pathPrefix: shim,
        });
        sandboxes.push(sandbox);
        return sandbox;
      },
    },
    evidence,
    gate: GATE,
    harnessTimeoutMs: 120_000,
  };
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A reproduced attempt with a retained candidate that rewrites the router as given. */
async function withCandidate(github: FakeGithub, router: string, scenario: GateScenario = {}) {
  const check = await checkRepairStart(
    { repository: { owner: OWNER, name: REPO, baseRef: BRANCH }, baseSha: null, expect: null },
    deps(github).check,
  );
  if (check.status !== "ready") throw new Error(`${check.reason}: ${check.detail}`);
  await evidence.write({ kind: "original_case", body: originalCaseJsonl(ORIGINAL) });
  const input: RepairAttemptInputV1 = repairInputFromCheck({
    source: {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: null,
      findingId: null,
      signalId: null,
    },
    check,
    originalCase: ORIGINAL,
  });
  const d = deps(github, scenario);
  const reproduced = await reproduceRepairAttempt(
    { projectId: "proj_1", attemptId: "att_1", input },
    d,
    { deadlineMs: 180_000 },
  );
  if (reproduced.outcome !== "reproduced") throw new Error(JSON.stringify(reproduced));
  const manifest = buildCandidateManifest({
    baseSha: input.repository.baseSha,
    inputSha256: repairInputSha256(input),
    sourceRoots: ["src"],
    files: [{ path: "src/router.mjs", base: Buffer.from(ROUTER), candidate: Buffer.from(router) }],
  });
  const ref = await evidence.write({
    kind: "candidate_manifest",
    body: candidateManifestBytes(manifest),
  });
  return {
    d,
    attempt: {
      projectId: "proj_1",
      attemptId: "att_1",
      state: "verifying",
      input,
      manifest: ref,
      reproductionSetupSha256: sha(evidence.objects.get("setup_output")!.body),
    },
  };
}

const held = async () => null;
const verify = (a: Awaited<ReturnType<typeof withCandidate>>, authority = held, d = a.d) =>
  verifyRepairCandidate(a.attempt, d, { deadlineMs: 180_000, authority });

describe.skipIf(!cacheReady && !REQUIRED)("verifying a candidate in a fresh sandbox", () => {
  it("verifies a fix: the original case passes and the healthy cases pass the gate", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const a = await withCandidate(github, FIXED);
    const reproductionSandbox = sandboxes[0];
    const result = await verify(a);
    if (result.outcome !== "verified") throw new Error(JSON.stringify(result));

    // A sandbox of its own, built from the base and the retained manifest; the reproduction's is gone.
    expect(sandboxes).toHaveLength(2);
    expect(reproductionSandbox.destroyCalls).toBeGreaterThan(0);
    expect(sandboxes[1].destroyCalls).toBeGreaterThan(0);
    expect(existsSync(join(root, "sandbox-1/repo/src/router.mjs"))).toBe(true);
    expect(readFileSync(join(root, "sandbox-1/repo/src/router.mjs"), "utf8")).toBe(FIXED);
    expect(readFileSync(join(root, "sandbox-0/repo/src/router.mjs"), "utf8")).toBe(ROUTER);

    // Both verdicts read again from the retained bytes, as the worker does, and the seal.
    const bytes = (kind: Parameters<typeof evidence.text>[0]) => evidence.objects.get(kind)!.body;
    expect(
      judgeRepairVerification({
        originalCase: parseOriginalCaseJsonl(bytes("original_case"))!,
        harnessVersion: a.attempt.input.recipe.harness.version,
        verification: {
          runJson: bytes("verification_run"),
          casesJsonl: bytes("verification_cases"),
        },
        gate: {
          exitCode: evidence.objects.get("gate_output")!.exitCode,
          stdout: bytes("gate_output"),
          runJson: bytes("gate_run"),
          casesJsonl: bytes("gate_cases"),
        },
        baselineCasesJsonl: bytes("baseline_cases"),
      }),
    ).toMatchObject({ status: "verified" });
    const receipt = (kind: Parameters<typeof evidence.text>[0]) => ({
      sha256: sha(bytes(kind)),
      sizeBytes: bytes(kind).length,
      exitCode: evidence.objects.get(kind)!.exitCode,
    });
    expect(result.seal).toBe(
      repairVerificationSeal({
        attemptId: "att_1",
        baseSha: a.attempt.input.repository.baseSha,
        inputSha256: repairInputSha256(a.attempt.input),
        receipts: {
          candidate_manifest: receipt("candidate_manifest"),
          verification_run: receipt("verification_run"),
          verification_cases: receipt("verification_cases"),
          verification_output: receipt("verification_output"),
          gate_run: receipt("gate_run"),
          gate_cases: receipt("gate_cases"),
          gate_output: receipt("gate_output"),
        },
        verdicts: { original: "passed", healthy: "passed" },
      }),
    );
    expect(JSON.parse(evidence.text("gate_output"))).toMatchObject({
      outcome: "ok",
      gate: { decision: "pass" },
    });
  }, 240_000);

  it("never verifies a candidate that leaves the original case failing, though the CLI exits 0", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const a = await withCandidate(github, COSMETIC);
    expect(await verify(a)).toMatchObject({
      outcome: "blocked",
      reason: "original_case_failed",
      seal: null,
    });
    expect(evidence.objects.get("verification_output")!.exitCode).toBe(0);
  }, 240_000);

  it("is blocked when a healthy case regresses (gate exit 18)", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const a = await withCandidate(github, REGRESSING);
    expect(await verify(a)).toMatchObject({
      outcome: "blocked",
      reason: "gate_regressed",
      codes: ["failed:failing_checks"],
    });
    expect(evidence.objects.get("gate_output")!.exitCode).toBe(18);
  }, 240_000);

  it("is blocked by a CLI too old for --gate (exit 2, no document)", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const a = await withCandidate(github, FIXED, { tooOld: true });
    expect(await verify(a)).toMatchObject({ outcome: "blocked", reason: "gate_usage" });
  }, 240_000);

  it("is blocked when the gate passes over fewer cases than the baseline's", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const a = await withCandidate(github, FIXED, { dropCase: "greeting", alwaysPass: true });
    expect(await verify(a)).toMatchObject({ outcome: "blocked", reason: "gate_cases_mismatch" });
  }, 240_000);

  it("is blocked when the gate prints a pass for a regressed run", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const a = await withCandidate(github, REGRESSING, { alwaysPass: true });
    expect(await verify(a)).toMatchObject({ outcome: "blocked", reason: "healthy_case_failed" });
  }, 240_000);

  it("is blocked when the install differs from the reproduction's", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const a = await withCandidate(github, FIXED);
    const setup = JSON.parse(evidence.text("setup_output"));
    setup.receipts.install.lockfileSha256 = "0".repeat(64);
    const forged = new TextEncoder().encode(JSON.stringify(setup));
    evidence.objects.set("setup_output", { body: Buffer.from(forged), exitCode: null });
    a.attempt.reproductionSetupSha256 = sha(forged);
    expect(await verify(a)).toMatchObject({ outcome: "blocked", reason: "install_mismatch" });
  }, 240_000);

  it("is blocked when the lease is lost between the two runs", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const a = await withCandidate(github, FIXED);
    let checks = 0;
    const result = await verify(a, async () => (++checks >= 2 ? "lease_lost" : null));
    expect(result).toMatchObject({ outcome: "blocked", reason: "lease_lost" });
    expect(evidence.objects.has("verification_output")).toBe(true);
    expect(evidence.objects.has("gate_output")).toBe(false);
  }, 240_000);

  it("refuses a manifest that does not apply to the base", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const a = await withCandidate(github, FIXED);
    const input = a.attempt.input;
    const stale = buildCandidateManifest({
      baseSha: input.repository.baseSha,
      inputSha256: repairInputSha256(input),
      sourceRoots: ["src"],
      files: [
        {
          path: "src/router.mjs",
          base: Buffer.from("// another base\n"),
          candidate: Buffer.from(FIXED),
        },
      ],
    });
    const bytes = candidateManifestBytes(stale);
    evidence.objects.set("candidate_manifest", { body: Buffer.from(bytes), exitCode: null });
    a.attempt.manifest = { sha256: sha(bytes), sizeBytes: bytes.length };
    expect(await verify(a)).toMatchObject({ outcome: "blocked", reason: "candidate_invalid" });
  }, 240_000);
});

describe.skipIf(!cacheReady && !REQUIRED)(
  "one verification stage: candidate, then fresh verification",
  () => {
    it("verifies the controller's fix from the retained manifest alone", async () => {
      const github = fakeGithub({ files: hostFixture() });
      const { d, attempt } = await withCandidate(github, FIXED);
      // A fresh attempt store holds only the reproduction: the candidate is the controller's.
      evidence.objects.delete("candidate_manifest");
      const faux = createFauxCore({ provider: "faux-repair" });
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("write", { label: "fix", path: "src/router.mjs", content: FIXED }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Refunds are created now."),
      ]);
      const result = await runRepairVerification(
        {
          projectId: "proj_1",
          attemptId: "att_1",
          state: "verifying",
          input: attempt.input,
          reproduction: {
            runSha256: sha(evidence.objects.get("reproduction_run")!.body),
            casesSha256: sha(evidence.objects.get("reproduction_cases")!.body),
            setupSha256: attempt.reproductionSetupSha256,
          },
        },
        {
          candidate: { ...d, model: { model: faux.getModel(), streamFn: faux.streamSimple } },
          verify: d,
        },
        { deadlineMs: 30 * 60_000, authority: held },
      );
      expect(result).toMatchObject({ outcome: "verified", reason: null });
      // Three sandboxes: the reproduction's, the candidate's and the verifier's, each destroyed.
      expect(sandboxes).toHaveLength(3);
      expect(sandboxes.every((s) => s.destroyCalls > 0)).toBe(true);
      expect(readFileSync(join(root, "sandbox-2/repo/src/router.mjs"), "utf8")).toBe(FIXED);
      // The manifest the verifier applied is the one the candidate retained.
      expect(result.evidence.candidate_manifest?.sha256).toBe(
        sha(evidence.objects.get("candidate_manifest")!.body),
      );
      expect(result.evidence.controller_transcript).not.toBeNull();
    }, 300_000);
  },
);

describe("verification refusals before any sandbox", () => {
  const attempt = (state: string) => ({
    projectId: "proj_1",
    attemptId: "att_1",
    state,
    input: {} as RepairAttemptInputV1,
    manifest: { sha256: "0".repeat(64), sizeBytes: 1 },
    reproductionSetupSha256: null,
  });

  it.each(["reproduced", "reproducing", "verified"])("verifies nothing in %s", async (state) => {
    const github = fakeGithub({ files: hostFixture() });
    const d = deps(github);
    expect(
      await verifyRepairCandidate(attempt(state), d, { deadlineMs: 60_000, authority: held }),
    ).toMatchObject({ outcome: "blocked", reason: "not_verifying" });
    expect(sandboxes).toHaveLength(0);
  });

  it("waits on a released strict gate", async () => {
    const github = fakeGithub({ files: hostFixture() });
    const d = { ...deps(github), gate: undefined };
    expect(
      await verifyRepairCandidate(attempt("verifying"), d, { deadlineMs: 60_000, authority: held }),
    ).toMatchObject({ outcome: "blocked", reason: "gate_unreleased" });
    expect(sandboxes).toHaveLength(0);
  });
});
