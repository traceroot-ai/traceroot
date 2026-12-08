import { describe, expect, it } from "vitest";
import type { InputSchema } from "@traceroot-ai/tools";
import { argumentChecker, describeShape } from "../validate.js";

const checkArguments = (
  toolName: string,
  schema: InputSchema,
  raw: unknown,
  options: { hidden?: ReadonlySet<string> } = {},
) => argumentChecker(toolName, schema, options.hidden ?? new Set())(raw);

const schema: InputSchema = {
  type: "object",
  properties: {
    trace_id: { type: "string", minLength: 1 },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    fields: { type: "string", enum: ["skeleton", "io", "metadata", "full"] },
    tags: { type: "array", items: { type: "string" }, maxItems: 2 },
    filters: {
      type: "array",
      items: {
        anyOf: [
          {
            type: "object",
            properties: {
              field: { const: "status" },
              value: { type: "string", enum: ["OK", "ERROR"] },
            },
            required: ["field", "value"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: {
              field: { const: "duration_ms" },
              value: { type: "number" },
            },
            required: ["field", "value"],
            additionalProperties: false,
          },
        ],
      },
    },
  },
  required: ["trace_id"],
  additionalProperties: false,
};

const fail = (raw: unknown, hidden?: string[]) => {
  const result = checkArguments("get_trace", schema, raw, {
    hidden: hidden ? new Set(hidden) : undefined,
  });
  if (result.ok) throw new Error("expected a failure");
  return result.message;
};

describe("argumentChecker", () => {
  it("accepts valid arguments as they are", () => {
    const args = {
      trace_id: "t1",
      limit: 5,
      fields: "io",
      filters: [{ field: "status", value: "OK" }],
    };
    expect(checkArguments("get_trace", schema, args)).toEqual({ ok: true, args });
  });

  it("treats missing arguments as an empty object", () => {
    const loose = { ...schema, required: [] };
    expect(checkArguments("get_trace", loose, undefined)).toEqual({ ok: true, args: {} });
  });

  it("names the tool, the bad path, the expected type and the value sent", () => {
    const message = fail({ trace_id: "t1", limit: "abc" });
    expect(message).toMatch(/^1 problem:\n/);
    expect(message).toContain('- limit: expected integer, got string "abc"');
  });

  it("names an unknown key and the one probably meant", () => {
    const message = fail({ trace_id: "t1", limitt: 5 });
    expect(message).toContain('- unknown argument "limitt" (did you mean "limit"?)');
    expect(fail({ traceId: "t1" })).toContain(
      'unknown argument "traceId" (did you mean "trace_id"?)',
    );
  });

  it("lists the accepted values of an enum", () => {
    expect(fail({ trace_id: "t1", fields: "everything" })).toContain(
      '- fields: expected one of "skeleton", "io", "metadata", "full", got string "everything"',
    );
  });

  it("reports every problem at once, and the missing required argument", () => {
    const message = fail({ limit: 0, tags: ["a", "b", 3] });
    expect(message).toContain('- missing required argument "trace_id"');
    expect(message).toContain("- limit: must be at least 1, got 0");
    expect(message).toContain("- tags: takes at most 2 item(s), got 3");
    expect(message).toContain("- tags[2]: expected string, got number 3");
  });

  it("ends with the accepted top-level shape", () => {
    const message = fail({ limit: 5 });
    expect(message).toContain(
      'get_trace takes one flat JSON object: {"trace_id": string (required), "limit": integer, ' +
        '"fields": "skeleton" | "io" | "metadata" | "full", "tags": array of string, ' +
        '"filters": array of object (one of several shapes; see the schema)}',
    );
  });

  it("explains a union by the branch the value claims to be", () => {
    const message = fail({
      trace_id: "t1",
      filters: [{ field: "status", value: "BROKEN", extra: 1 }],
    });
    expect(message).toContain(
      '- filters[0].value: expected one of "OK", "ERROR", got string "BROKEN"',
    );
    expect(message).toContain('- filters[0]: unknown field "extra"');
  });

  it("names a union's accepted tags, and the closest, when the value claims none of them", () => {
    const result = checkArguments("list_traces", schema, {
      trace_id: "t1",
      filters: [{ field: "duration", value: 5 }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain(
      'filters[0].field: must be one of "status", "duration_ms", got "duration"; did you mean "duration_ms"?',
    );
    expect(result.message).not.toContain("does not match any accepted shape");
  });

  it("explains a union without a shared tag by the branch with the fewest problems", () => {
    const loose: InputSchema = {
      type: "object",
      properties: { when: { anyOf: [{ type: "string", minLength: 3 }, { type: "integer" }] } },
      required: [],
    };
    const result = checkArguments("t", loose, { when: "ab" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).not.toContain("does not match any accepted shape");
    expect(result.message).toContain("when");
  });

  it("unwraps arguments sent inside a single wrapper object", () => {
    for (const key of ["arguments", "params", "input", "args"]) {
      expect(checkArguments("get_trace", schema, { [key]: { trace_id: "t1" } })).toEqual({
        ok: true,
        args: { trace_id: "t1" },
        unwrappedFrom: key,
      });
    }
  });

  it("explains a wrapped call whose inner arguments are wrong, from the inner object", () => {
    const message = fail({ arguments: { trace_id: "t1", limit: "x" } });
    expect(message).toContain('- limit: expected integer, got string "x"');
    expect(message).toContain('read from inside "arguments"; send them at the top level');
  });

  it("does not unwrap a wrapper key next to other keys", () => {
    expect(fail({ arguments: { trace_id: "t1" }, limit: 2 })).toContain(
      'unknown argument "arguments"',
    );
  });

  it("explains a hidden param instead of calling it unknown", () => {
    expect(fail({ trace_id: "t1", project_id: "p" }, ["project_id"])).toContain(
      'argument "project_id" is not accepted here',
    );
  });

  it("refuses arguments that are not an object", () => {
    expect(fail(["t1"])).toContain("the arguments must be a JSON object, got an array");
  });

  it("describes a shape with no params as an empty object", () => {
    expect(
      describeShape({ type: "object", properties: {}, required: [], additionalProperties: false }),
    ).toBe("{}");
  });
});

describe("inherited property names", () => {
  it.each(["toString", "constructor", "__proto__"])("calls %s an unknown argument", (name) => {
    const result = checkArguments("get_trace", schema, JSON.parse(`{"trace_id":"t1","${name}":1}`));
    expect(result.ok).toBe(false);
  });
});

describe("many bad list items", () => {
  it("lists at most 20 problems and counts the rest", () => {
    const filters = Array.from({ length: 2_000 }, () => ({}));
    const started = performance.now();
    const result = checkArguments("get_trace", schema, { trace_id: "t1", filters });
    const elapsed = performance.now() - started;

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("filters[0]");
    expect(result.message).not.toContain("filters[19]");
    expect(result.message).toContain("and 20 more problems");
    expect(result.message).toContain("and problems in 1980 more places, not listed");
    expect(elapsed).toBeLessThan(2_000);
  });

  it("refuses arguments too large to explain by their first problem, quickly", () => {
    const filters = Array.from({ length: 300_000 }, () => ({}));
    const started = performance.now();
    const result = checkArguments("get_trace", schema, { trace_id: "t1", filters });
    const elapsed = performance.now() - started;

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("filters[0]");
    expect(result.message).toContain("too large to list every problem");
    expect(result.message.length).toBeLessThan(5_000);
    expect(elapsed).toBeLessThan(2_000);
  });

  it("counts each item of a nested list as its own place", () => {
    const nested: InputSchema = {
      type: "object",
      properties: { spec: { type: "object", properties: { filters: schema.properties.filters } } },
      required: [],
    };
    const filters = Array.from({ length: 1_000 }, () => ({}));
    const result = checkArguments("run_widget_query", nested, { spec: { filters } });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("spec.filters[0]");
    expect(result.message).toContain("more places, not listed");
    expect(result.message.length).toBeLessThan(5_000);
  });
});

describe("a very long unknown argument name", () => {
  it("is refused quickly, without a suggestion", () => {
    const name = "x".repeat(200_000);
    const started = performance.now();
    const result = checkArguments("get_trace", schema, { trace_id: "t1", [name]: 1 });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).not.toContain("did you mean");
  });
});
