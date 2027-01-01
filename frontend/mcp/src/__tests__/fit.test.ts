import { describe, expect, it } from "vitest";
import { CURSOR_WITHHELD, DEFAULT_MAX_VALUE_CHARS, fitToBudget } from "../fit.js";

const hint = "Ask for less and call again.";

describe("fitToBudget", () => {
  it("returns a result under the limit unchanged", () => {
    const value = { data: [1, 2, 3] };
    const fitted = fitToBudget(value, 1_000, { hint });
    expect(fitted).toEqual({ value, text: '{"data":[1,2,3]}', truncated: false });
  });

  it("cuts long strings first, with a marker that says how much went", () => {
    const long = "y".repeat(DEFAULT_MAX_VALUE_CHARS + 500);
    const fitted = fitToBudget({ input: long, name: "ok" }, 10_300, { hint });
    expect(fitted.truncated).toBe(true);
    expect(fitted.text.length).toBeLessThanOrEqual(10_300);
    const parsed = JSON.parse(fitted.text);
    expect(parsed.name).toBe("ok");
    expect(parsed.input).toBe("y".repeat(DEFAULT_MAX_VALUE_CHARS) + "…[truncated 500 chars]");
    expect(parsed._hint).toBe(hint);
    expect(parsed).not.toHaveProperty("_truncated");
    expect(fitted.value).toEqual(parsed);
  });

  it("drops the tail of the largest list, keeps the head, and counts what went by path", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `row-${i}`, note: "z".repeat(100) }));
    const tags = ["a", "b", "c"];
    const fitted = fitToBudget({ data: rows, tags, next_cursor: "abc" }, 5_000, { hint });
    expect(fitted.text.length).toBeLessThanOrEqual(5_000);
    const parsed = JSON.parse(fitted.text);
    expect(parsed.data[0].id).toBe("row-0");
    expect(parsed.data.length).toBeLessThan(200);
    expect(parsed._truncated).toEqual({ data: 200 - parsed.data.length });
    // Smaller lists and scalars are left alone.
    expect(parsed.tags).toEqual(tags);
    // Following the cursor would skip the dropped rows.
    expect(parsed.next_cursor).toBeNull();
  });

  it("reaches into nested lists with an indexed path", () => {
    const spans = Array.from({ length: 300 }, (_, i) => ({
      span_id: `s${i}`,
      name: "n".repeat(50),
    }));
    const fitted = fitToBudget({ trace: { spans } }, 3_000, { hint });
    const parsed = JSON.parse(fitted.text);
    expect(fitted.text.length).toBeLessThanOrEqual(3_000);
    expect(Object.keys(parsed._truncated)).toEqual(["trace.spans"]);
    expect(parsed.trace.spans.length + parsed._truncated["trace.spans"]).toBe(300);
  });

  it("moves a list at the root under items so it can carry the markers", () => {
    const list = Array.from({ length: 100 }, (_, i) => `item-${i}-${"q".repeat(40)}`);
    const fitted = fitToBudget(list, 1_000, { hint });
    const parsed = JSON.parse(fitted.text);
    expect(Array.isArray(parsed.items)).toBe(true);
    expect(parsed._truncated.items).toBe(100 - parsed.items.length);
  });

  it("lowers the string cap when there is no list left to shorten", () => {
    const value = { a: "a".repeat(9_000), b: "b".repeat(9_000), c: "c".repeat(9_000) };
    const fitted = fitToBudget(value, 4_000, { hint });
    expect(fitted.text.length).toBeLessThanOrEqual(4_000);
    const parsed = JSON.parse(fitted.text);
    for (const key of ["a", "b", "c"]) {
      expect(parsed[key]).toMatch(/^[abc]+…\[truncated \d+ chars\]$/);
    }
  });

  it("always returns parseable JSON within the limit, however small", () => {
    const value = { rows: Array.from({ length: 50 }, (_, i) => ({ i, v: "w".repeat(300) })) };
    for (const limit of [10_000, 2_000, 600, 300, 100, 30]) {
      const fitted = fitToBudget(value, limit, { hint });
      expect(() => JSON.parse(fitted.text)).not.toThrow();
      expect(fitted.text.length).toBeLessThanOrEqual(limit);
      expect(fitted.truncated).toBe(true);
    }
  });

  it("encodes a scalar result as-is when it fits", () => {
    expect(fitToBudget("hello", 100).text).toBe('"hello"');
    expect(fitToBudget(null, 100).text).toBe("null");
  });
});

describe("run_sql results", () => {
  const options = { sqlResult: true, hint };
  const columns = [
    { name: "id", type: "UInt64" },
    { name: "notes", type: "Array(String)" },
  ];

  it("leaves other tools' columns and rows under the generic fitting rules", () => {
    const table = { columns, rows: [[1, Array(100).fill("end")]] };
    const fitted = fitToBudget(table, 400, { hint });
    const parsed = JSON.parse(fitted.text);
    expect(parsed._truncated).toEqual({ "rows[0]": 1 });
    expect(parsed.rows).toEqual([[1]]);
  });

  it("drops whole rows before shortening cells and counts only the missing rows", () => {
    const rows = Array.from({ length: 5 }, (_, i) => [i, ["x".repeat(500), "end"]]);
    const table = {
      columns,
      rows,
      row_count: 5,
      truncated: false,
      elapsed_ms: 4,
      next_cursor: "c",
    };
    const fitted = fitToBudget(table, 1_500, { ...options, maxValueChars: 200 });
    expect(fitted.text.length).toBeLessThanOrEqual(1_500);
    expect(JSON.parse(fitted.text)).toEqual({
      ...table,
      rows: rows.slice(0, 2),
      row_count: 2,
      truncated: true,
      next_cursor: null,
      _truncated: { rows: 3 },
      _hint: `${hint} ${CURSOR_WITHHELD}`,
    });
    expect(rows).toHaveLength(5);
  });

  it("cuts strings inside cells without trimming nested arrays or long column names", () => {
    const table = {
      columns: [columns[0], { name: "n".repeat(300), type: "Array(String)" }],
      rows: [[1, ["x".repeat(2_000), "end"]]],
      row_count: 1,
      truncated: true,
      next_cursor: "c",
    };
    const fitted = fitToBudget(table, 800, { ...options, maxValueChars: 200 });
    expect(fitted.text.length).toBeLessThanOrEqual(800);
    expect(JSON.parse(fitted.text)).toEqual({
      ...table,
      rows: [[1, ["x".repeat(200) + "…[truncated 1800 chars]", "end"]]],
      _hint: hint,
    });
  });

  it("uses the oversized fallback when even the schema or one intact row cannot fit", () => {
    for (const table of [
      { columns: Array(100).fill(columns[0]), rows: [] },
      { columns, rows: [[1, Array(100).fill("end")]] },
    ]) {
      const fitted = fitToBudget(table, 400, options);
      expect(fitted.text.length).toBeLessThanOrEqual(400);
      expect(JSON.parse(fitted.text)).toEqual({
        _truncated: true,
        _hint: expect.stringContaining("too large"),
      });
    }
  });
});

describe("a page that lost items", () => {
  const page = {
    items: Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, body: "x".repeat(500) })),
    next_cursor: "after-c19",
  };

  it("withholds next_cursor, which would skip the dropped items, and says what to do", () => {
    const { value } = fitToBudget(page, 8_000, { hint: "Ask for less." });
    const fitted = value as { items: unknown[]; next_cursor: unknown; _hint: string };
    expect(fitted.items.length).toBeLessThan(20);
    expect(fitted.next_cursor).toBeNull();
    expect(fitted._hint).toBe(`Ask for less. ${CURSOR_WITHHELD}`);
  });

  it("keeps next_cursor when only strings were cut", () => {
    const one = { items: [{ id: "c0", body: "x".repeat(20_000) }], next_cursor: "after-c0" };
    const { value } = fitToBudget(one, 15_000, { hint: "Ask for less." });
    expect((value as { next_cursor: unknown }).next_cursor).toBe("after-c0");
  });
});

describe("a cut string", () => {
  it("never ends on half of a surrogate pair", () => {
    const value = { text: "a".repeat(199) + "😀".repeat(200) };
    const { value: fitted } = fitToBudget(value, 600, { maxValueChars: 200 });
    const text = (fitted as { text: string }).text;
    expect(text.startsWith("a".repeat(199) + "…")).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text)).toBe(false);
  });
});
