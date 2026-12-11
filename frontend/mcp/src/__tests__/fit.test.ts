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
      const [, kept, count] = /^([abc]+)…\[truncated (\d+) chars\]$/.exec(parsed[key])!;
      // Counted against the original 9,000, not the string an earlier round left.
      expect(kept!.length + Number(count)).toBe(9_000);
    }
  });

  it("counts every character that went when a string is cut in two rounds", () => {
    const value = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`field_${i}`, "x".repeat(20_000)]),
    );
    const fitted = fitToBudget(value, 80_000, { hint });
    expect(fitted.text.length).toBeLessThanOrEqual(80_000);
    const parsed = JSON.parse(fitted.text);
    for (let i = 0; i < 12; i++) {
      // The first cap (10,000) leaves 120,000 characters, so it halves to 5,000.
      expect(parsed[`field_${i}`]).toBe("x".repeat(5_000) + "…[truncated 15000 chars]");
    }
  });

  it("counts a field that holds another field's cut text against its own length", () => {
    // `b` is exactly what the first pass leaves of `a`, so it must not be read as `a`'s cut.
    const a = "x".repeat(20_000);
    const b = "x".repeat(DEFAULT_MAX_VALUE_CHARS) + "…[truncated 10000 chars]";
    const fitted = fitToBudget({ a, b, c: "y".repeat(20_000) }, 1_500, { hint });
    expect(fitted.text.length).toBeLessThanOrEqual(1_500);
    const parsed = JSON.parse(fitted.text);
    for (const [key, original] of [
      ["a", a],
      ["b", b],
    ] as const) {
      const [, kept, count] = /^(x+)…\[truncated (\d+) chars\]$/.exec(parsed[key])!;
      expect(kept!.length + Number(count)).toBe(original.length);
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
