import { describe, expect, it } from "vitest";
import { forEachSpanRow, formatSpanHeader, spanLine } from "../span-line.js";

describe("forEachSpanRow", () => {
  it("visits rows in order and counts the lines that hold no object", () => {
    const names: unknown[] = [];
    const jsonl = ['{"name":"a"}', "", "not json", "[1]", "null", '{"name":"b"}', ""].join("\n");
    expect(forEachSpanRow(jsonl, (row) => names.push(row.name))).toBe(3);
    expect(names).toEqual(["a", "b"]);
  });

  it("lets an error from the visitor through instead of counting the line", () => {
    expect(() =>
      forEachSpanRow('{"name":"a"}', () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
  });
});

describe("formatSpanHeader", () => {
  it("shows every part a row has", () => {
    const row = {
      name: "chat",
      span_kind: "LLM",
      model_name: "gpt-x",
      status: "ERROR",
      span_start_time: "2026-10-20 09:14:02.000",
      span_end_time: "2026-10-20T09:14:03.250Z",
      total_tokens: "120",
      cost: 0.5,
      parent_span_id: "p",
    };
    expect(formatSpanHeader(spanLine(row, 2, new Map([["p", 1]])))).toBe(
      "[2] chat · LLM · gpt-x · ERROR · 1.25s · 120 tokens · $0.5 · parent [1]",
    );
  });

  it("leaves out absent, zero and unknown parts", () => {
    const row = { total_tokens: 0, cost: null, parent_span_id: "elsewhere" };
    expect(formatSpanHeader(spanLine(row, 1, new Map()))).toBe("[1] (unnamed) · SPAN · OK");
  });
});
