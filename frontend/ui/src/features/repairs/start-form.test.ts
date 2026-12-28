import { describe, expect, it } from "vitest";
import { PrepareRepairAttemptRequestSchema } from "@traceroot/core/repair-attempts";
import { prepareRequestFromForm, repositoryFromGitRepo, startFormFromSeed } from "./start-form";

const SOURCE = { traceId: "trace-1", findingId: "finding-1", signalId: "sig-1" };

describe("prefilling the start form from the trace", () => {
  it("takes the repository, branch and input the trace recorded", () => {
    expect(
      startFormFromSeed(SOURCE, {
        gitRepo: "https://github.com/acme/support-agent.git",
        gitRef: "refs/heads/release",
        input: '{"intent":"refund","orderId":"o-77"}',
      }),
    ).toEqual({
      repository: "acme/support-agent",
      branch: "release",
      caseId: "finding-finding-1",
      input: '{\n  "intent": "refund",\n  "orderId": "o-77"\n}',
      expected: "",
    });
  });

  it("never prefills the expected value: it is the member's assertion", () => {
    expect(startFormFromSeed(SOURCE, { gitRepo: null, gitRef: null, input: "x" }).expected).toBe(
      "",
    );
  });

  it("falls back to main for a recorded commit, and quotes an input that is not JSON", () => {
    const form = startFormFromSeed(
      { ...SOURCE, findingId: null },
      { gitRepo: "git@github.com:acme/agent.git", gitRef: "a".repeat(40), input: "refund o-77" },
    );
    expect(form).toMatchObject({
      repository: "acme/agent",
      branch: "main",
      caseId: "trace-trace-1",
      input: '"refund o-77"',
    });
  });

  it("leaves a repository it cannot read as GitHub's empty", () => {
    expect(repositoryFromGitRepo("https://gitlab.com/acme/agent")).toBe("");
    expect(repositoryFromGitRepo(null)).toBe("");
    expect(repositoryFromGitRepo("acme/support-agent")).toBe("acme/support-agent");
  });
});

describe("the prepare request a form describes", () => {
  const form = {
    repository: "acme/support-agent",
    branch: "main",
    caseId: "refund-create",
    input: '{"intent":"refund"}',
    expected: '{"tool":"refunds.create"}',
  };

  it("is a request the prepare route accepts", () => {
    const result = prepareRequestFromForm(SOURCE, form);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request).toEqual({
      source: { traceId: "trace-1", spanId: null, findingId: "finding-1", signalId: "sig-1" },
      repository: { owner: "acme", name: "support-agent", baseRef: "main" },
      originalCase: {
        id: "refund-create",
        input: { intent: "refund" },
        expected: { tool: "refunds.create" },
      },
    });
    expect(PrepareRepairAttemptRequestSchema.safeParse(result.request).success).toBe(true);
  });

  it("names every field that is wrong", () => {
    const result = prepareRequestFromForm(SOURCE, {
      repository: "support-agent",
      branch: "",
      caseId: "-bad id",
      input: "{",
      expected: "{}",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors).sort()).toEqual(
      ["branch", "caseId", "expected", "input", "repository"].sort(),
    );
    expect(result.errors.expected).toContain("empty");
  });
});
