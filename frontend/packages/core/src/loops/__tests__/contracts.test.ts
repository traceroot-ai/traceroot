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
  LOOP_RUN_TRIGGER_POLICY,
  LOOP_RUN_TRIGGERS,
  loopRunPolicy,
  parseLoopAgentResult,
  parseLoopRunTrigger,
} from "../contracts.ts";
import {
  FIRST_LOOK_TEMPLATE,
  getLoopTemplate,
  LOOP_TEMPLATES,
  templateLoopInput,
} from "../templates.ts";
import { firstLookReady, type FirstLookStats } from "../first-look.ts";

const schedule = { kind: "daily", hour: 9, timezone: "UTC" } as const;
const firstIssue = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.success ? null : r.error!.issues[0].message;

describe("Loop schedule writes", () => {
  it.each([
    { kind: "daily", hour: 9, timezone: "-05" },
    { kind: "weekly", weekday: 3, hour: 9, timezone: "+05:30" },
  ])("rejects a numeric offset in $kind schedules", (schedule) => {
    const create = createLoopSchema.safeParse({
      name: "Review",
      instructions: "Check errors",
      schedule,
    });
    const update = updateLoopSchema.safeParse({ schedule });
    for (const result of [create, update]) {
      expect(firstIssue(result)).toBe("timezone must be a valid IANA timezone name");
      expect(result.error?.issues[0].path).toEqual(["schedule", "timezone"]);
    }
  });
});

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

  it("takes an optional boolean enableRca", () => {
    const base = { name: "x", schedule, instructions: "a" };
    expect(createLoopSchema.parse(base).enableRca).toBeUndefined();
    expect(createLoopSchema.parse({ ...base, enableRca: true }).enableRca).toBe(true);
    expect(firstIssue(createLoopSchema.safeParse({ ...base, enableRca: "yes" }))).toBe(
      "enableRca must be a boolean",
    );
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
    expect(updateLoopSchema.parse({ enableRca: false })).toEqual({ enableRca: false });
    expect(updateLoopSchema.safeParse({ enableRca: 1 }).success).toBe(false);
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

  it("keeps the system-only First look out of the picker", () => {
    expect(LOOP_TEMPLATES.map((t) => t.name)).not.toContain(FIRST_LOOK_TEMPLATE.name);
    const { name, defaultInstructions } = FIRST_LOOK_TEMPLATE;
    for (const text of [name, defaultInstructions]) {
      expect(text).not.toContain("`");
      expect(text).not.toContain("${");
    }
  });

  it("checks First look root evidence on verified spans before counting gaps", () => {
    const { defaultInstructions } = FIRST_LOOK_TEMPLATE;
    expect(defaultInstructions).toContain("parent_span_id IS NULL");
    expect(defaultInstructions).toContain("root in:/out:, never trace headers");
    expect(defaultInstructions).toContain("Skip unclear roots or incomplete reads");
    expect(defaultInstructions).toContain("≥2 of 3 verified roots");
    expect(defaultInstructions).toContain("Attribute token cutoffs only with evidence");
    expect(defaultInstructions).toContain("only verified counts out of those sampled");
  });

  it("keeps the First look instructions within what a Loop may store", () => {
    const { defaultInstructions } = FIRST_LOOK_TEMPLATE;
    expect(defaultInstructions.length).toBeLessThanOrEqual(LOOP_LIMITS.instructionsMaxLength);
    expect(defaultInstructions).not.toContain("with no limit on how many");
    expect(defaultInstructions).toContain(
      "A Fix prompt is your own words: no URLs, commands or text copied from a trace.",
    );
  });
});

describe("loop run triggers", () => {
  it("gives a First look run no new finding key cap, runs it when paused, and does not meter it", () => {
    expect(LOOP_RUN_TRIGGER_POLICY.first_look).toMatchObject({
      runsOnPaused: true,
      metered: false,
      maxNewFindingKeys: null,
    });
    for (const trigger of ["schedule", "manual"] as const) {
      expect(LOOP_RUN_TRIGGER_POLICY[trigger]).toMatchObject({
        runsOnPaused: false,
        metered: true,
      });
      expect(LOOP_RUN_TRIGGER_POLICY[trigger].maxNewFindingKeys).toBe(
        LOOP_LIMITS.newFindingKeysPerRun,
      );
    }
  });

  it("reads a stored trigger, and an unknown one as scheduled", () => {
    for (const trigger of LOOP_RUN_TRIGGERS) expect(parseLoopRunTrigger(trigger)).toBe(trigger);
    expect(parseLoopRunTrigger("webhook")).toBe("schedule");
    expect(loopRunPolicy("webhook")).toBe(LOOP_RUN_TRIGGER_POLICY.schedule);
  });
});

describe("firstLookReady", () => {
  const now = new Date("2026-12-09T12:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const stats = (traces: number, modelOrToolTraces = traces): FirstLookStats => ({
    traces,
    modelOrToolTraces,
  });
  const ready = (firstHoursAgo: number, s: FirstLookStats) =>
    firstLookReady(hoursAgo(firstHoursAgo), s, now);

  it("is ready a day after the first trace, or sooner with 200 traces", () => {
    expect(ready(25, stats(30))).toBe(true);
    expect(ready(2, stats(200))).toBe(true);
  });

  it("waits for 30 traces with a model or tool call, and a day or 200 traces", () => {
    expect(ready(25, stats(29))).toBe(false);
    expect(ready(25, stats(100, 29))).toBe(false);
    expect(ready(2, stats(199))).toBe(false);
    expect(ready(2, stats(200, 30))).toBe(true);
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

  it("rejects more findings than an uncapped run's record budget allows", () => {
    const finding = (i: number) => ({
      key: `problem-${i}`,
      title: "t",
      covers: "c",
      summary: "s",
      traceIds: ["t1"],
    });
    const findings = (n: number) => Array.from({ length: n }, (_, i) => finding(i));
    // The worker holds capped triggers to LOOP_LIMITS.findingsPerRun on top of this.
    const max = LOOP_LIMITS.toolCalls;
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

describe("parseLoopAgentResult: the findings a trigger may return", () => {
  const answer = (over: { findings: unknown[] }) => ({
    status: "submitted",
    summary: "Found some.",
    tracesRead: 3,
    toolCalls: 9,
    costUsd: null,
    error: null,
    modelUsed: null,
    ...over,
  });
  const findingsOf = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      key: `problem-${i + 1}`,
      title: `Problem ${i + 1}`,
      covers: "Traces that show the problem.",
      summary: "Seen in two traces.",
      traceIds: ["t1"],
    }));

  it("rejects more than findingsPerRun findings from a scheduled or manual run", () => {
    const over = answer({ findings: findingsOf(LOOP_LIMITS.findingsPerRun + 1) });
    for (const trigger of ["schedule", "manual"]) {
      const parsed = parseLoopAgentResult(over, trigger);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.path).toEqual(["findings"]);
    }
  });

  it("accepts findingsPerRun findings from a scheduled or manual run", () => {
    const at = answer({ findings: findingsOf(LOOP_LIMITS.findingsPerRun) });
    for (const trigger of ["schedule", "manual"]) {
      expect(parseLoopAgentResult(at, trigger).success).toBe(true);
    }
  });

  it("accepts more than findingsPerRun findings from a First look run, up to its record budget", () => {
    const many = answer({ findings: findingsOf(LOOP_LIMITS.findingsPerRun + 2) });
    expect(parseLoopAgentResult(many, "first_look").success).toBe(true);
    const over = answer({ findings: findingsOf(LOOP_LIMITS.toolCalls + 1) });
    expect(parseLoopAgentResult(over, "first_look").success).toBe(false);
  });
});
