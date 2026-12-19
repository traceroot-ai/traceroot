import { describe, expect, it } from "vitest";
import { CURSOR_KEPT, CURSOR_WITHHELD, DEFAULT_MAX_VALUE_CHARS, fitToBudget } from "../fit.js";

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

  // A case whose input is a long conversation.
  const messages = Array.from({ length: 100 }, (_, i) => ({ role: "user", content: `${i}` }));

  it("keeps next_cursor when only a list inside an item lost items", () => {
    // A smaller limit cannot help a page of one, so withholding the cursor
    // would leave the rest of the list unreachable.
    const one = { items: [{ id: "c0", input: { messages } }], next_cursor: "after-c0" };
    const { value } = fitToBudget(one, 2_000, { hint: "Ask for less." });
    const fitted = value as {
      items: { input: { messages: unknown[] } }[];
      next_cursor: unknown;
      _truncated: Record<string, number>;
      _hint: string;
    };
    expect(fitted.items).toHaveLength(1);
    expect(fitted._truncated).toEqual({
      "items[0].input.messages": 100 - fitted.items[0]!.input.messages.length,
    });
    expect(fitted.next_cursor).toBe("after-c0");
    expect(fitted._hint).toBe(`Ask for less. ${CURSOR_KEPT}`);
  });

  it("withholds next_cursor when the page lost items as well as a list inside one", () => {
    const two = {
      items: [
        { id: "c0", input: { messages } },
        { id: "c1", input: { messages } },
      ],
      next_cursor: "after-c1",
    };
    const { value } = fitToBudget(two, 2_000, { hint: "Ask for less." });
    const fitted = value as { next_cursor: unknown; _truncated: Record<string, number> };
    expect(Object.keys(fitted._truncated).sort()).toEqual(["items", "items[0].input.messages"]);
    expect(fitted.next_cursor).toBeNull();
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
