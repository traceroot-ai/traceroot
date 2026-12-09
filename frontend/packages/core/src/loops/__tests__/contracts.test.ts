import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createLoopSchema,
  loopAgentResultSchema,
  loopFindingSchema,
  loopStatusActionSchema,
  updateLoopSchema,
  LOOP_INSTRUCTIONS_REQUIRED,
  LOOP_LIMITS,
} from "../contracts.ts";
import {
  FIRST_LOOK_TEMPLATE,
  getLoopTemplate,
  LOOP_TEMPLATE_IDS,
  LOOP_TEMPLATES,
  templateLoopInput,
} from "../templates.ts";
import { firstLookReady, type FirstLookStats } from "../first-look.ts";

const schedule = { kind: "daily", hour: 9, timezone: "UTC" } as const;
const firstIssue = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.success ? null : r.error!.issues[0].message;

describe("createLoopSchema", () => {
  it("requires instructions for every Loop, templated or custom", () => {
    for (const template of ["coding-agents", null, undefined]) {
      expect(firstIssue(createLoopSchema.safeParse({ name: "x", schedule, template }))).toBe(
        LOOP_INSTRUCTIONS_REQUIRED,
      );
      expect(
        firstIssue(
          createLoopSchema.safeParse({ name: "x", schedule, template, instructions: "  " }),
        ),
      ).toBe(LOOP_INSTRUCTIONS_REQUIRED);
    }
    expect(firstIssue(createLoopSchema.safeParse({ name: "x", schedule, instructions: 3 }))).toBe(
      "instructions must be text",
    );
  });

  it("accepts a templated Loop with its template's prompt, trimmed", () => {
    const prompt = getLoopTemplate("coding-agents")!.defaultInstructions;
    const parsed = createLoopSchema.parse({
      name: " Weekly review ",
      template: "coding-agents",
      instructions: `${prompt}\n`,
      schedule,
    });
    expect(parsed.name).toBe("Weekly review");
    expect(parsed.instructions).toBe(prompt.trim());
    expect(
      createLoopSchema.safeParse({ name: "x", schedule, instructions: "Look for timeouts" })
        .success,
    ).toBe(true);
  });

  it("rejects an unknown template, an empty or long name, and a bad source", () => {
    expect(
      firstIssue(
        createLoopSchema.safeParse({ name: "x", schedule, template: "nope", instructions: "a" }),
      ),
    ).toContain("template");
    expect(
      firstIssue(createLoopSchema.safeParse({ name: "  ", schedule, instructions: "a" })),
    ).toContain("name");
    expect(
      firstIssue(
        createLoopSchema.safeParse({
          name: "n".repeat(LOOP_LIMITS.nameMaxLength + 1),
          schedule,
          instructions: "a",
        }),
      ),
    ).toContain("at most");
    expect(
      firstIssue(
        createLoopSchema.safeParse({ name: "x", schedule, instructions: "a", source: "other" }),
      ),
    ).toContain("source");
  });

  it("bounds the lookback window", () => {
    const base = { name: "x", schedule, instructions: "a" };
    expect(createLoopSchema.safeParse({ ...base, lookbackHours: 721 }).success).toBe(false);
    expect(createLoopSchema.safeParse({ ...base, lookbackHours: 720 }).success).toBe(true);
  });
});

describe("LOOP_LIMITS.defaultLookbackHours", () => {
  it("matches the Prisma column default, which cannot import the constant", () => {
    const schemaPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../prisma/schema.prisma",
    );
    const match = readFileSync(schemaPath, "utf8").match(/lookbackHours\s+Int\s+@default\((\d+)\)/);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(LOOP_LIMITS.defaultLookbackHours);
  });
});

describe("updateLoopSchema", () => {
  it("accepts any subset, including none", () => {
    expect(updateLoopSchema.safeParse({}).success).toBe(true);
    expect(updateLoopSchema.safeParse({ dryRun: true }).success).toBe(true);
  });

  it("does not let a patch blank the instructions, templated or not", () => {
    expect(firstIssue(updateLoopSchema.safeParse({ instructions: "" }))).toBe(
      LOOP_INSTRUCTIONS_REQUIRED,
    );
    expect(
      firstIssue(updateLoopSchema.safeParse({ template: "coding-agents", instructions: " " })),
    ).toBe(LOOP_INSTRUCTIONS_REQUIRED);
    // Left out is untouched: the stored prompt stays.
    expect(updateLoopSchema.safeParse({ template: null }).success).toBe(true);
    expect(updateLoopSchema.safeParse({ template: null, instructions: "mine" }).success).toBe(true);
  });
});

describe("loopStatusActionSchema and templates", () => {
  it("allows pause and resume only", () => {
    expect(loopStatusActionSchema.safeParse({ action: "pause" }).success).toBe(true);
    expect(loopStatusActionSchema.safeParse({ action: "delete" }).success).toBe(false);
  });

  it("looks a template up by id", () => {
    expect(getLoopTemplate("coding-agents")).toBe(LOOP_TEMPLATES[0]);
    expect(getLoopTemplate("nope")).toBeNull();
    expect(getLoopTemplate(null)).toBeNull();
  });

  it("builds a valid create body from a template, on its daily hour in the given zone", () => {
    const input = templateLoopInput("cost-drivers", "Asia/Tokyo")!;
    expect(input).toEqual({
      name: "Cost drivers",
      template: "cost-drivers",
      instructions: LOOP_TEMPLATES[1].defaultInstructions,
      schedule: { kind: "daily", hour: 9, timezone: "Asia/Tokyo" },
    });
    expect(createLoopSchema.safeParse(input).success).toBe(true);
    expect(templateLoopInput(null, "UTC")).toBeNull();
  });

  it("keeps the system-only First look out of the picker, capped at one new finding key", () => {
    expect(LOOP_TEMPLATES.map((t) => t.id)).not.toContain("first-look");
    expect(LOOP_TEMPLATE_IDS).not.toContain("first-look");
    const template = getLoopTemplate("first-look");
    expect(template).toBe(FIRST_LOOK_TEMPLATE);
    expect(template!.maxNewFindingKeys).toBe(1);
    for (const text of [template!.name, template!.description, template!.defaultInstructions]) {
      expect(text).not.toContain("`");
      expect(text).not.toContain("${");
    }
    expect(templateLoopInput("first-look", "UTC")?.template).toBe("first-look");
  });
});

describe("firstLookReady", () => {
  const now = new Date("2026-12-09T12:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const stats = (traces: number, hasLlmOrToolSpans = true): FirstLookStats => ({
    traces,
    hasLlmOrToolSpans,
  });
  const ready = (
    firstHoursAgo: number | null,
    s: FirstLookStats,
    { firstLookTime = null as Date | null, signupHoursAgo = 48 } = {},
  ) =>
    firstLookReady(
      {
        firstTraceReceiveTime: firstHoursAgo === null ? null : hoursAgo(firstHoursAgo),
        firstLookTime,
        signupTime: hoursAgo(signupHoursAgo),
      },
      s,
      now,
    );

  it("is ready a day after the first trace, or sooner with 200 traces", () => {
    expect(ready(25, stats(30))).toBe(true);
    expect(ready(2, stats(200))).toBe(true);
  });

  it("waits for 30 traces, a model or tool call, and a day or 200 traces", () => {
    expect(ready(25, stats(29))).toBe(false);
    expect(ready(25, stats(30, false))).toBe(false);
    expect(ready(2, stats(199))).toBe(false);
  });

  it("is not ready once claimed, or before a first trace", () => {
    expect(ready(25, stats(200), { firstLookTime: hoursAgo(1) })).toBe(false);
    expect(ready(null, stats(200))).toBe(false);
  });

  it("gives up 14 days after signup, even with a recent first trace", () => {
    expect(ready(25, stats(200), { signupHoursAgo: 14 * 24 + 1 })).toBe(false);
    expect(ready(25, stats(200), { signupHoursAgo: 14 * 24 - 1 })).toBe(true);
  });
});

describe("loopFindingSchema", () => {
  const finding = {
    key: "checkout-timeouts",
    title: "Checkout times out",
    covers: "Payment calls that time out.",
    summary: "14 of 220 traces.",
    traceIds: ["t1"],
  };

  it("accepts a finding the agent records", () => {
    expect(loopFindingSchema.safeParse(finding).success).toBe(true);
  });

  it.each(["ab", "a1", "404-errors", "checkout-payment-timeouts", "a".repeat(63)])(
    "accepts the key %s",
    (key) => {
      expect(loopFindingSchema.safeParse({ ...finding, key }).success).toBe(true);
    },
  );

  it.each([
    ["a key that is not kebab-case", { key: "Checkout" }],
    ["a one-character key", { key: "a" }],
    ["a 64-character key", { key: "a".repeat(64) }],
    ["a key with a leading hyphen", { key: "-checkout" }],
    ["a key with a trailing hyphen", { key: "checkout-" }],
    ["a key with a repeated hyphen", { key: "checkout--timeouts" }],
    ["an empty title", { title: "" }],
    ["a 121-character title", { title: "x".repeat(121) }],
    ["no traces", { traceIds: [] }],
    ["21 traces", { traceIds: Array.from({ length: 21 }, (_, i) => `t${i}`) }],
    ["a repeated trace", { traceIds: ["t1", "t1"] }],
  ])("rejects %s", (_name, override) => {
    expect(loopFindingSchema.safeParse({ ...finding, ...override }).success).toBe(false);
  });
});

describe("loopAgentResultSchema", () => {
  const result = {
    status: "submitted",
    summary: "Nothing new.",
    tracesRead: 3,
    toolCalls: 9,
    costUsd: null,
    error: null,
    modelUsed: { model: "claude-opus-4-8", provider: "anthropic", source: "system" },
    findings: [],
  };

  it("accepts the agent's answer", () => {
    expect(loopAgentResultSchema.safeParse(result).success).toBe(true);
    // A turn that never started ran on no model.
    expect(loopAgentResultSchema.safeParse({ ...result, modelUsed: null }).success).toBe(true);
  });

  it("rejects an answer that does not say which model it ran on", () => {
    const { modelUsed: _modelUsed, ...withoutModel } = result;
    expect(loopAgentResultSchema.safeParse(withoutModel).success).toBe(false);
    expect(
      loopAgentResultSchema.safeParse({
        ...result,
        modelUsed: { ...result.modelUsed, source: "x" },
      }).success,
    ).toBe(false);
  });

  it("rejects an answer without findings or with an unknown status", () => {
    const { findings: _findings, ...withoutFindings } = result;
    expect(loopAgentResultSchema.safeParse(withoutFindings).success).toBe(false);
    expect(loopAgentResultSchema.safeParse({ ...result, status: "done" }).success).toBe(false);
  });

  it("rejects more findings than a run may record", () => {
    const finding = (i: number) => ({
      key: `problem-${i}`,
      title: "t",
      covers: "c",
      summary: "s",
      traceIds: ["t1"],
    });
    const findings = (n: number) => Array.from({ length: n }, (_, i) => finding(i));
    const max = LOOP_LIMITS.findingsPerRun;
    expect(loopAgentResultSchema.safeParse({ ...result, findings: findings(max) }).success).toBe(
      true,
    );
    expect(
      loopAgentResultSchema.safeParse({ ...result, findings: findings(max + 1) }).success,
    ).toBe(false);
  });

  it("rejects a finding key recorded twice", () => {
    const finding = { key: "same-key", title: "t", covers: "c", summary: "s", traceIds: ["t1"] };
    const twice = [finding, { ...finding, traceIds: ["t2"] }];
    expect(loopAgentResultSchema.safeParse({ ...result, findings: twice }).success).toBe(false);
  });
});
