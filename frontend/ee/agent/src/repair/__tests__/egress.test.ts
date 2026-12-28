/**
 * Which repositories may get a candidate on the sandbox's network, and the
 * pin point for the strict gate.
 */
import { describe, expect, it } from "vitest";
import {
  candidateEgressProblem,
  repairFixtureRepositoryIds,
  sandboxEgressExcludesGithub,
} from "../egress.js";
import { GATE_CAPABLE_TOOLCHAIN, gateCapability, TOOLCHAIN_PINS } from "../harness-allowlist.js";

describe("sandbox egress and real repositories", () => {
  it("counts only Docker with networking off as excluding GitHub", () => {
    expect(sandboxEgressExcludesGithub("docker", { network: "none" })).toBe(true);
    expect(sandboxEgressExcludesGithub("docker", { network: "open" })).toBe(false);
    // Daytona's essential services include GitHub on every tier.
    expect(sandboxEgressExcludesGithub("daytona", { network: "none" })).toBe(false);
    expect(sandboxEgressExcludesGithub("daytona", { network: "open" })).toBe(false);
  });

  it("blocks a real repository on an open network, on every provider", () => {
    for (const [provider, network] of [
      ["daytona", "open"],
      ["daytona", "none"],
      ["docker", "open"],
    ] as const) {
      expect(candidateEgressProblem({ provider, network, repositoryId: 990001, env: {} })).toEqual(
        expect.objectContaining({ reason: "egress_unrestricted" }),
      );
    }
  });

  it("lets the deployment's synthetic fixture repositories run, and any repository with no network", () => {
    const env = { REPAIR_FIXTURE_REPOSITORY_IDS: " 990001 , 12" };
    expect(
      candidateEgressProblem({ provider: "daytona", network: "open", repositoryId: 990001, env }),
    ).toBeNull();
    expect(
      candidateEgressProblem({ provider: "daytona", network: "open", repositoryId: 13, env }),
    ).not.toBeNull();
    expect(
      candidateEgressProblem({ provider: "docker", network: "none", repositoryId: 13, env: {} }),
    ).toBeNull();
  });

  it("reads only plain positive ids from the fixture list", () => {
    expect([
      ...repairFixtureRepositoryIds({ REPAIR_FIXTURE_REPOSITORY_IDS: "1,0x10,-2,3.5,,abc,07,42" }),
    ]).toEqual(["1", "42"]);
    expect(repairFixtureRepositoryIds({}).size).toBe(0);
  });

  it("matches a listed id exactly, even past the largest exact number", () => {
    // 2^53 + 1 would round to 2^53 as a number and let that other repository run.
    const env = { REPAIR_FIXTURE_REPOSITORY_IDS: "9007199254740993" };
    expect(
      candidateEgressProblem({
        provider: "daytona",
        network: "open",
        repositoryId: 9007199254740992,
        env,
      }),
    ).toEqual(expect.objectContaining({ reason: "egress_unrestricted" }));
  });
});

describe("the strict gate's pin point", () => {
  it("has no gate-capable toolchain released yet, so the pinned one is not", () => {
    expect(GATE_CAPABLE_TOOLCHAIN).toBeNull();
    expect(gateCapability()).toEqual(
      expect.objectContaining({ ok: false, reason: "gate_unreleased" }),
    );
    // The pinned CLI 0.10.0 has no --gate at all.
    expect(TOOLCHAIN_PINS["traceroot-cli"]).toBe("0.10.0");
  });

  it("once set, needs both the CLI and the SDK at or above it", () => {
    const gate = { cli: "0.12.0", sdk: "0.9.0" };
    const pins = (cli: string, sdk: string) => ({
      "traceroot-cli": cli,
      "@traceroot-ai/traceroot": sdk,
      tsx: "4.21.0",
    });
    expect(gateCapability(pins("0.12.0", "0.9.0"), gate)).toEqual({ ok: true });
    expect(gateCapability(pins("0.13.1", "1.0.0"), gate)).toEqual({ ok: true });
    expect(gateCapability(pins("0.11.9", "0.9.0"), gate)).toMatchObject({ ok: false });
    expect(gateCapability(pins("0.12.0", "0.8.3"), gate)).toMatchObject({ ok: false });
    expect(gateCapability(pins("0.12.0-rc.1", "0.9.0"), gate)).toMatchObject({ ok: false });
  });
});
