import { describe, expect, it, vi } from "vitest";
import {
  MAX_REPORTED_SPANS,
  MAX_RULE_CONDITIONS,
  evaluateRuleConfig,
  readRuleTrace,
  validateRuleConfig,
} from "../lib/rule-detector";

/** A span row as the worker's spans-jsonl download serializes it. */
function span(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    span_id: "s1",
    trace_id: "t1",
    parent_span_id: null,
    name: "step",
    span_kind: "SPAN",
    status: "OK",
    status_message: null,
    model_name: null,
    cost: null,
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    input: '"hello"',
    output: '"world"',
    metadata: null,
    ...overrides,
  };
}

const jsonl = (...rows: Record<string, unknown>[]) => rows.map((r) => JSON.stringify(r)).join("\n");

const MISSING_DATA = {
  conditions: [
    { field: "input", op: "is_empty" },
    { field: "output", op: "is_empty" },
  ],
};

describe("evaluateRuleConfig: empty input and output", () => {
  it.each([
    ["SQL NULL", null],
    ["blank text", "   "],
    ['JSON "null"', "null"],
    ["a JSON empty string", '""'],
    ["a JSON empty object", "{}"],
    ["a JSON empty array", "[]"],
  ])("flags output stored as %s", (_label, output) => {
    const result = evaluateRuleConfig(jsonl(span({ output })), MISSING_DATA);
    expect(result.identified).toBe(true);
    expect(result.data.matched_spans[0].matched_conditions).toEqual(["output is empty"]);
  });

  it("does not flag spans whose input and output carry data", () => {
    const result = evaluateRuleConfig(
      jsonl(span({}), span({ span_id: "s2", input: '{"q":1}', output: "[0]" })),
      MISSING_DATA,
    );
    expect(result).toMatchObject({ identified: false, summary: "" });
    expect(result.data.checked_span_count).toBe(2);
  });

  it("counts every matched span and names the first ones in the summary", () => {
    const result = evaluateRuleConfig(
      jsonl(
        span({ span_id: "a", name: "llm-call", span_kind: "LLM", output: null }),
        span({ span_id: "b" }),
        span({ span_id: "c", name: "tool", span_kind: "TOOL", input: "{}" }),
      ),
      MISSING_DATA,
    );
    expect(result.identified).toBe(true);
    expect(result.data.matched_span_count).toBe(2);
    expect(result.data.matched_spans.map((s) => s.span_id)).toEqual(["a", "c"]);
    expect(result.summary).toBe(
      '"llm-call" (LLM): output is empty; "tool" (TOOL): input is empty (2 of 3 checked spans matched)',
    );
  });

  it("lists at most MAX_REPORTED_SPANS spans but counts all of them", () => {
    const rows = Array.from({ length: MAX_REPORTED_SPANS + 5 }, (_, i) =>
      span({ span_id: `s${i}`, output: null }),
    );
    const result = evaluateRuleConfig(jsonl(...rows), MISSING_DATA);
    expect(result.data.matched_span_count).toBe(MAX_REPORTED_SPANS + 5);
    expect(result.data.matched_spans).toHaveLength(MAX_REPORTED_SPANS);
    expect(result.summary).toMatch(/; and 22 more \(25 of 25 checked spans matched\)$/);
  });
});

describe("evaluateRuleConfig: scope and matching", () => {
  it("checks only the listed span kinds, case-insensitively", () => {
    const rows = jsonl(
      span({ span_id: "root", span_kind: "AGENT", input: null }),
      span({ span_id: "llm", span_kind: "LLM", output: '""' }),
    );
    const result = evaluateRuleConfig(rows, { ...MISSING_DATA, spanKinds: ["llm"] });
    expect(result.data.checked_span_count).toBe(1);
    expect(result.data.matched_spans.map((s) => s.span_id)).toEqual(["llm"]);
  });

  it('needs every condition on the same span with match "all"', () => {
    const rule = {
      match: "all",
      conditions: [
        { field: "span_kind", op: "equals", value: "LLM" },
        { field: "total_tokens", op: "greater_than", value: 1000 },
      ],
    };
    const rows = jsonl(
      span({ span_id: "small", span_kind: "LLM", total_tokens: 10 }),
      span({ span_id: "tool", span_kind: "TOOL", total_tokens: 5000 }),
    );
    expect(evaluateRuleConfig(rows, rule).identified).toBe(false);
    const big = jsonl(span({ span_id: "big", span_kind: "LLM", total_tokens: 5000 }));
    expect(evaluateRuleConfig(big, rule).data.matched_spans[0].matched_conditions).toEqual([
      'span_kind = "LLM"',
      "total_tokens > 1000",
    ]);
  });
});

describe("evaluateRuleConfig: field access", () => {
  it("reads a nested path inside metadata JSON text", () => {
    const rule = { conditions: [{ field: "metadata.user.tier", op: "equals", value: "free" }] };
    const rows = jsonl(span({ metadata: JSON.stringify({ user: { tier: "free" } }) }));
    expect(evaluateRuleConfig(rows, rule).identified).toBe(true);
  });

  it("indexes arrays inside input", () => {
    const rule = {
      conditions: [{ field: "input.messages.0.role", op: "not_equals", value: "system" }],
    };
    const rows = jsonl(span({ input: JSON.stringify({ messages: [{ role: "user" }] }) }));
    expect(evaluateRuleConfig(rows, rule).identified).toBe(true);
  });

  it("treats a missing metadata key as missing, not as a match for equals", () => {
    const rows = jsonl(span({ metadata: "{}" }));
    expect(
      evaluateRuleConfig(rows, { conditions: [{ field: "metadata.env", op: "is_missing" }] })
        .identified,
    ).toBe(true);
    expect(
      evaluateRuleConfig(rows, {
        conditions: [{ field: "metadata.env", op: "equals", value: "prod" }],
      }).identified,
    ).toBe(false);
  });

  it("never reads inherited properties", () => {
    const rows = jsonl(span({ metadata: "{}" }));
    const rule = { conditions: [{ field: "metadata.toString", op: "exists" }] };
    expect(evaluateRuleConfig(rows, rule).identified).toBe(false);
  });

  it("compares numbers that arrive as numeric text", () => {
    const rule = { conditions: [{ field: "cost", op: "greater_than", value: 0.5 }] };
    expect(evaluateRuleConfig(jsonl(span({ cost: "0.75" })), rule).identified).toBe(true);
    expect(evaluateRuleConfig(jsonl(span({ cost: null })), rule).identified).toBe(false);
  });

  it("supports contains, not_contains, in and not_in", () => {
    const rows = jsonl(span({ status: "ERROR", status_message: "rate limit exceeded" }));
    const check = (op: string, field: string, value: unknown) =>
      evaluateRuleConfig(rows, { conditions: [{ field, op, value }] }).identified;
    expect(check("contains", "status_message", "rate limit")).toBe(true);
    expect(check("not_contains", "status_message", "rate limit")).toBe(false);
    expect(check("in", "status", ["ERROR", "TIMEOUT"])).toBe(true);
    expect(check("not_in", "status", ["ERROR"])).toBe(false);
  });
});

describe("evaluateRuleConfig: values stored as JSON text", () => {
  const holds = (row: Record<string, unknown>, cond: Record<string, unknown>) =>
    evaluateRuleConfig(jsonl(span(row)), { conditions: [cond] }).identified;

  it("matches a typed string against a field that parses to a number or boolean", () => {
    expect(holds({ input: "42" }, { field: "input", op: "equals", value: "42" })).toBe(true);
    expect(holds({ output: "true" }, { field: "output", op: "equals", value: "true" })).toBe(true);
    expect(holds({ output: "true" }, { field: "output", op: "contains", value: "true" })).toBe(
      true,
    );
  });

  it("finds a snippet copied with its original spacing in a whole JSON field", () => {
    const output = '{"answer": "Your order is delayed"}';
    expect(holds({ output }, { field: "output", op: "contains", value: '"answer": "Your' })).toBe(
      true,
    );
    expect(
      holds({ output }, { field: "output", op: "not_contains", value: '"answer": "Your' }),
    ).toBe(false);
  });
});

describe("evaluateRuleConfig: review fixes", () => {
  const holds = (row: Record<string, unknown>, rule: Record<string, unknown>) =>
    evaluateRuleConfig(jsonl(span(row)), rule).identified;

  it("finds text inside objects in a list", () => {
    const input = JSON.stringify({ messages: [{ role: "user", content: "hello there" }] });
    expect(
      holds(
        { input },
        { conditions: [{ field: "input.messages", op: "contains", value: "hello" }] },
      ),
    ).toBe(true);
  });

  it("trims span kinds before matching", () => {
    const rule = {
      spanKinds: [" llm "],
      conditions: [{ field: "output", op: "is_empty" }],
    };
    expect(holds({ span_kind: "LLM", output: '""' }, rule)).toBe(true);
  });

  it("refuses an overlong span kind", () => {
    expect(
      validateRuleConfig({ spanKinds: ["x".repeat(65)], conditions: MISSING_DATA.conditions }),
    ).toMatch(/at most 64 characters/);
  });

  it("parses each JSON field once per span, however many conditions read it", () => {
    const parse = vi.spyOn(JSON, "parse");
    const conditions = Array.from({ length: 10 }, (_, i) => ({
      field: `metadata.k${i}`,
      op: "exists",
    }));
    evaluateRuleConfig(jsonl(span({ metadata: '{"k0": 1}' })), { conditions });
    // one parse for the JSONL line, one for metadata
    expect(parse).toHaveBeenCalledTimes(2);
    parse.mockRestore();
  });

  it("reads a shared trace once for every rule that checks it", () => {
    const trace = readRuleTrace(
      jsonl(span({ span_id: "a", output: '""' }), span({ span_id: "b", output: '"ok"' })),
    );
    const parse = vi.spyOn(JSON, "parse");
    const first = evaluateRuleConfig(trace, MISSING_DATA);
    const second = evaluateRuleConfig(trace, {
      conditions: [{ field: "output", op: "contains", value: "ok" }],
    });
    // Two spans, each with input and output read: four field parses in all,
    // none for the lines (already read) and none repeated by the second rule.
    expect(parse).toHaveBeenCalledTimes(4);
    parse.mockRestore();
    expect(first.data.matched_span_count).toBe(1);
    expect(second.data.matched_span_count).toBe(1);
  });

  it("bounds a long value in the rendered condition", () => {
    const long = "y".repeat(900);
    const result = evaluateRuleConfig(jsonl(span({ status_message: long })), {
      conditions: [{ field: "status_message", op: "equals", value: long }],
    });
    const [rendered] = result.data.matched_spans[0].matched_conditions;
    expect(rendered.length).toBeLessThan(160);
    expect(rendered.endsWith("…")).toBe(true);
  });
});

describe("evaluateRuleConfig: negative ops", () => {
  const holds = (row: Record<string, unknown>, cond: Record<string, unknown>) =>
    evaluateRuleConfig(jsonl(span(row)), { conditions: [cond] }).identified;

  it("do not match a span that has no value in the field", () => {
    expect(
      holds({ model_name: null }, { field: "model_name", op: "not_in", value: ["gpt-4o"] }),
    ).toBe(false);
    expect(
      holds({ model_name: "" }, { field: "model_name", op: "not_equals", value: "gpt-4o" }),
    ).toBe(false);
    expect(
      holds({ metadata: "{}" }, { field: "metadata.env", op: "not_contains", value: "prod" }),
    ).toBe(false);
  });

  it("match a span whose value differs", () => {
    expect(
      holds({ model_name: "o3" }, { field: "model_name", op: "not_in", value: ["gpt-4o"] }),
    ).toBe(true);
    expect(
      holds({ model_name: "o3" }, { field: "model_name", op: "not_equals", value: "gpt-4o" }),
    ).toBe(true);
  });
});

describe("evaluateRuleConfig: robustness", () => {
  it("skips unreadable lines and reports how many there were", () => {
    const rows = ["not json", JSON.stringify(span({ output: null })), "[1,2]", ""].join("\n");
    const result = evaluateRuleConfig(rows, MISSING_DATA);
    expect(result.identified).toBe(true);
    expect(result.data.unreadable_span_lines).toBe(2);
  });

  it("is not identified for a trace with no spans", () => {
    expect(evaluateRuleConfig("", MISSING_DATA)).toMatchObject({ identified: false });
  });

  it("returns an error instead of evaluating an invalid stored rule", () => {
    const result = evaluateRuleConfig(jsonl(span({})), { conditions: [] });
    expect(result.identified).toBe(false);
    expect(result.error).toBe("Invalid rule: ruleConfig.conditions must be a non-empty array");
  });

  it("gives the same result on every run", () => {
    const rows = jsonl(span({ output: null }), span({ span_id: "s2", input: "{}" }));
    expect(evaluateRuleConfig(rows, MISSING_DATA)).toEqual(evaluateRuleConfig(rows, MISSING_DATA));
  });
});

describe("validateRuleConfig", () => {
  it("accepts the Missing Data rule", () => {
    expect(validateRuleConfig({ ...MISSING_DATA, match: "any", spanKinds: ["LLM"] })).toBeNull();
  });

  it.each([
    [null, "ruleConfig must be an object"],
    [{ conditions: [] }, "ruleConfig.conditions must be a non-empty array"],
    [
      { conditions: [{ field: "input", op: "is_empty" }], extra: 1 },
      'ruleConfig has an unknown key "extra"',
    ],
    [
      { conditions: [{ field: "attributes.tokens", op: "exists" }] },
      'ruleConfig.conditions[0]: field "attributes.tokens" is not a span field',
    ],
    [
      { conditions: [{ field: "status.code", op: "exists" }] },
      'ruleConfig.conditions[0]: field "status.code": only input, output and metadata take a nested path',
    ],
    [
      { conditions: [{ field: "metadata.__proto__", op: "exists" }] },
      'ruleConfig.conditions[0]: field "metadata.__proto__" uses a reserved name',
    ],
    [
      { conditions: [{ field: "input", op: "matches" }] },
      "ruleConfig.conditions[0]: op must be one of",
    ],
    [
      { conditions: [{ field: "input", op: "is_empty", value: true }] },
      "ruleConfig.conditions[0]: is_empty takes no value",
    ],
    [
      { conditions: [{ field: "total_tokens", op: "greater_than", value: "10" }] },
      "ruleConfig.conditions[0]: greater_than needs a number value",
    ],
    [
      { conditions: [{ field: "status", op: "in", value: [] }] },
      "ruleConfig.conditions[0]: in needs a list of 1 to 50",
    ],
    [
      { conditions: [{ field: "status", op: "contains", value: "" }] },
      "ruleConfig.conditions[0]: contains needs a non-empty string value",
    ],
    [
      { conditions: [{ field: "input", op: "is_empty" }], match: "some" },
      'ruleConfig.match must be "any" or "all"',
    ],
    [
      { conditions: [{ field: "input", op: "is_empty" }], spanKinds: [] },
      "ruleConfig.spanKinds must be a list",
    ],
  ])("rejects %j", (config, message) => {
    expect(validateRuleConfig(config)).toContain(message);
  });

  it("caps the number of conditions", () => {
    const conditions = Array.from({ length: MAX_RULE_CONDITIONS + 1 }, () => ({
      field: "input",
      op: "is_empty",
    }));
    expect(validateRuleConfig({ conditions })).toBe(
      `ruleConfig.conditions can hold at most ${MAX_RULE_CONDITIONS} conditions`,
    );
  });
});
