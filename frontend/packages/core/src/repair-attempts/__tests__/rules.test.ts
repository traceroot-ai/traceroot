import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_REQUIRED_EVIDENCE,
  LEASED_REPAIR_STATES,
  REPAIR_ATTEMPT_STATES,
  REPAIR_EVIDENCE_KINDS,
  REPAIR_OUTPUT_EVIDENCE_KINDS,
  REPAIR_TRANSITIONS,
  SWEEP_EXPIRES_REPAIR_STATES,
  TERMINAL_REPAIR_STATES,
} from "../contracts.ts";
import {
  canRepairTransition,
  holdsRepairLease,
  isRepairLeaseLive,
  repairApprovalReadiness,
  projectTraceTtlDays,
  repairEvidenceExpiresAt,
} from "../rules.ts";
import { repairAttemptsEnabledFor, repairAttemptsSwitchedOn } from "../flag.ts";
import { canonicalJson, repairInputSha256 } from "../digest.ts";

const parity = JSON.parse(
  readFileSync(join(import.meta.dirname, "retention-parity.json"), "utf8"),
) as {
  expiryVectors: {
    lastStateChangeAt: string;
    sourceTraceStartTime: string;
    traceTtlDays: number | null;
    expiresAt: string;
  }[];
  sweepExpiresStates: string[];
  evidenceKinds: string[];
  outputKinds: string[];
};

const NOW = new Date("2026-12-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

describe("transition table", () => {
  it("lists every state, and terminal states have no way out", () => {
    expect(Object.keys(REPAIR_TRANSITIONS).sort()).toEqual([...REPAIR_ATTEMPT_STATES].sort());
    for (const state of TERMINAL_REPAIR_STATES) expect(REPAIR_TRANSITIONS[state]).toEqual([]);
  });

  it("allows the stages in order and nothing that skips one", () => {
    expect(canRepairTransition("pending", "reproducing")).toBe(true);
    expect(canRepairTransition("reproducing", "reproduced")).toBe(true);
    expect(canRepairTransition("reproduced", "verifying")).toBe(true);
    expect(canRepairTransition("verifying", "verified")).toBe(true);
    expect(canRepairTransition("verified", "awaiting_approval")).toBe(true);
    expect(canRepairTransition("awaiting_approval", "publishing")).toBe(true);
    expect(canRepairTransition("publishing", "published")).toBe(true);

    expect(canRepairTransition("pending", "verifying")).toBe(false);
    expect(canRepairTransition("reproduced", "awaiting_approval")).toBe(false);
    expect(canRepairTransition("not_reproduced", "verifying")).toBe(false);
    expect(canRepairTransition("verified", "publishing")).toBe(false);
    expect(canRepairTransition("published", "publishing")).toBe(false);
  });

  it("only lets running stages be interrupted, and never publishing", () => {
    const into = Object.entries(REPAIR_TRANSITIONS)
      .filter(([, to]) => to.includes("interrupted"))
      .map(([from]) => from)
      .sort();
    expect(into).toEqual(["reproducing", "verifying"]);
  });

  it("refuses unknown states on either side", () => {
    expect(canRepairTransition("merged", "published")).toBe(false);
    expect(canRepairTransition("pending", "merged")).toBe(false);
  });

  it("lets the sweep expire only idle, non-terminal states", () => {
    for (const state of SWEEP_EXPIRES_REPAIR_STATES) {
      expect(canRepairTransition(state, "expired"), state).toBe(true);
    }
    for (const state of LEASED_REPAIR_STATES) {
      expect(canRepairTransition(state, "expired"), state).toBe(false);
    }
    expect([...SWEEP_EXPIRES_REPAIR_STATES]).toEqual(parity.sweepExpiresStates);
  });

  it("matches the evidence kinds the backend accepts", () => {
    expect([...REPAIR_EVIDENCE_KINDS]).toEqual(parity.evidenceKinds);
    expect([...REPAIR_OUTPUT_EVIDENCE_KINDS]).toEqual(parity.outputKinds);
  });
});

describe("leases", () => {
  const live = { leaseOwner: "w1", leaseExpiresAt: new Date(NOW.getTime() + 1000) };

  it("is live only with an owner and an expiry ahead", () => {
    expect(isRepairLeaseLive(live, NOW)).toBe(true);
    expect(isRepairLeaseLive({ ...live, leaseExpiresAt: NOW }, NOW)).toBe(false);
    expect(isRepairLeaseLive({ ...live, leaseOwner: null }, NOW)).toBe(false);
    expect(isRepairLeaseLive({ leaseOwner: "w1", leaseExpiresAt: null }, NOW)).toBe(false);
  });

  it("is held only by its owner, in a leased state", () => {
    expect(holdsRepairLease({ ...live, state: "reproducing" }, "w1", NOW)).toBe(true);
    expect(holdsRepairLease({ ...live, state: "reproducing" }, "w2", NOW)).toBe(false);
    expect(holdsRepairLease({ ...live, state: "reproduced" }, "w1", NOW)).toBe(false);
  });
});

describe("evidence expiry", () => {
  it.each(parity.expiryVectors)(
    "change $lastStateChangeAt, trace $sourceTraceStartTime, TTL $traceTtlDays → $expiresAt",
    (vector) => {
      const expiresAt = repairEvidenceExpiresAt({
        lastStateChangeAt: new Date(vector.lastStateChangeAt),
        sourceTraceStartTime: new Date(vector.sourceTraceStartTime),
        traceTtlDays: vector.traceTtlDays,
      });
      expect(expiresAt.toISOString()).toBe(vector.expiresAt);
    },
  );

  it("never outlives the trace a case was copied from late in its life", () => {
    // TTL 7: a trace started 29 days before the attempt's last change has already
    // expired, so the evidence copied from it has too.
    const changed = new Date("2026-12-01T00:00:00Z");
    const expiresAt = repairEvidenceExpiresAt({
      lastStateChangeAt: changed,
      sourceTraceStartTime: new Date(changed.getTime() - 29 * DAY),
      traceTtlDays: 7,
    });
    expect(expiresAt.getTime()).toBe(changed.getTime() - 22 * DAY);
  });

  it("keeps evidence 90 days from the last change when the project sets no TTL", () => {
    const changed = new Date("2026-12-01T00:00:00Z");
    for (const traceTtlDays of [null, undefined, 0, -1, 1.5]) {
      expect(
        repairEvidenceExpiresAt({
          lastStateChangeAt: changed,
          sourceTraceStartTime: new Date("2020-01-01T00:00:00Z"),
          traceTtlDays,
        }).getTime(),
      ).toBe(changed.getTime() + 90 * DAY);
    }
  });

  it("reads a TTL only as a positive whole number of days", () => {
    expect(projectTraceTtlDays(7)).toBe(7);
    expect([null, undefined, 0, -3, 2.5].map(projectTraceTtlDays)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});

describe("approval readiness", () => {
  const ready = () => ({
    state: "awaiting_approval",
    inputSupported: true,
    evidenceExpiredAt: null as Date | null,
    evidenceExpiresAt: new Date(NOW.getTime() + DAY),
    receipts: APPROVAL_REQUIRED_EVIDENCE.map((kind: string) => ({
      kind,
      expiredAt: null as Date | null,
    })),
  });

  it("is ready with every required receipt, unexpired, while awaiting approval", () => {
    expect(repairApprovalReadiness(ready(), NOW)).toEqual({ ready: true, blockers: [] });
  });

  it("is blocked by expired evidence, by sweep or by time", () => {
    expect(repairApprovalReadiness({ ...ready(), evidenceExpiredAt: NOW }, NOW).blockers).toEqual([
      "evidence_expired",
    ]);
    expect(repairApprovalReadiness({ ...ready(), evidenceExpiresAt: NOW }, NOW).blockers).toEqual([
      "evidence_expired",
    ]);
  });

  it("is blocked by a missing or expired required receipt", () => {
    const view = ready();
    view.receipts = view.receipts.filter((r) => r.kind !== "gate_output");
    view.receipts[0] = { kind: view.receipts[0].kind, expiredAt: NOW };
    expect(repairApprovalReadiness(view, NOW).blockers).toEqual([
      "expired_evidence:original_case",
      "missing_evidence:gate_output",
    ]);
  });

  it("does not need the optional receipts, and ignores unknown kinds", () => {
    const view = ready();
    view.receipts.push({ kind: "future_kind", expiredAt: NOW });
    expect(repairApprovalReadiness(view, NOW).ready).toBe(true);
  });

  it("fails closed on the wrong state, an unknown state or an unreadable input", () => {
    expect(repairApprovalReadiness({ ...ready(), state: "verified" }, NOW).blockers).toEqual([
      "not_awaiting_approval",
    ]);
    expect(repairApprovalReadiness({ ...ready(), state: "approved_v2" }, NOW).blockers).toEqual([
      "unknown_state",
    ]);
    expect(repairApprovalReadiness({ ...ready(), inputSupported: false }, NOW).blockers).toEqual([
      "unsupported_input_version",
    ]);
  });
});

describe("rollout switch", () => {
  it("reads the deployment switch's spellings in one place", () => {
    for (const value of ["true", "1", "yes", "on", " ON "]) {
      expect(repairAttemptsSwitchedOn({ REPAIR_ATTEMPTS_ENABLED: value }), value).toBe(true);
    }
    for (const value of [undefined, "", "false", "0", "off", "enabled"]) {
      expect(repairAttemptsSwitchedOn({ REPAIR_ATTEMPTS_ENABLED: value }), String(value)).toBe(
        false,
      );
    }
  });

  it("needs the deployment switch and the project on the allowlist", () => {
    const on = { REPAIR_ATTEMPTS_ENABLED: "true", REPAIR_ATTEMPTS_PROJECT_IDS: " p1 ,p2," };
    expect(repairAttemptsEnabledFor("p1", on)).toBe(true);
    expect(repairAttemptsEnabledFor("p2", on)).toBe(true);
    expect(repairAttemptsEnabledFor("p3", on)).toBe(false);
    expect(repairAttemptsEnabledFor("p1", { ...on, REPAIR_ATTEMPTS_ENABLED: "false" })).toBe(false);
    expect(repairAttemptsEnabledFor("p1", { REPAIR_ATTEMPTS_PROJECT_IDS: "p1" })).toBe(false);
  });

  it("allows no project when the allowlist is empty", () => {
    expect(repairAttemptsEnabledFor("p1", { REPAIR_ATTEMPTS_ENABLED: "on" })).toBe(false);
    expect(
      repairAttemptsEnabledFor("p1", {
        REPAIR_ATTEMPTS_ENABLED: "1",
        REPAIR_ATTEMPTS_PROJECT_IDS: " , ",
      }),
    ).toBe(false);
  });
});

describe("input digest", () => {
  it("does not depend on key order", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: null }] })).toBe('{"a":[{"c":null,"d":2}],"b":1}');
    expect(repairInputSha256({ b: 1, a: 2 })).toBe(repairInputSha256({ a: 2, b: 1 }));
    expect(repairInputSha256({ a: 1 })).not.toBe(repairInputSha256({ a: 2 }));
  });
});
