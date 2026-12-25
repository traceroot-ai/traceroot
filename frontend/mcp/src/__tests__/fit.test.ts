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

describe("a list with items to keep", () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: `row-${i}`, note: "z".repeat(100) }));
  const ids = (value: unknown) => (value as { data: { id: string }[] }).data.map((row) => row.id);
  const index = (id: string) => Number(id.slice("row-".length));

  it("drops other items from the tail and keeps the marked ones, in order", () => {
    const keep = () => new Set([37, 98]);
    const fitted = fitToBudget({ data: rows }, 3_000, { hint, keep });
    expect(fitted.text.length).toBeLessThanOrEqual(3_000);
    const parsed = JSON.parse(fitted.text);
    const kept = ids(parsed);
    expect(kept).toContain("row-37");
    expect(kept).toContain("row-98");
    expect(kept[0]).toBe("row-0");
    // Original order, and the items that went are the latest of the others.
    const positions = kept.map(index);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    const others = positions.filter((i) => i !== 37 && i !== 98);
    expect(others).toEqual(others.map((_, i) => i));
    expect(parsed._truncated).toEqual({ data: 100 - kept.length });
  });

  it("asks the rule about the list being cut, by path, and only about lists", () => {
    const seen: string[] = [];
    const keep = (array: readonly unknown[], path: string) => {
      seen.push(`${path}:${array.length}`);
      return undefined;
    };
    fitToBudget({ trace: { spans: rows } }, 3_000, { hint, keep });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toBe("trace.spans:100");
    expect(seen.every((entry) => entry.startsWith("trace.spans:"))).toBe(true);
  });

  it("drops kept items from the tail too when they alone do not fit, and says so to the hint", () => {
    const cuts: { dropped: Record<string, number>; keptDropped: Record<string, number> }[] = [];
    const keep = () => new Set(rows.map((_, i) => i).filter((i) => i % 2 === 1));
    const fitted = fitToBudget({ data: rows }, 1_500, {
      keep,
      hint: (cut) => {
        cuts.push({ dropped: { ...cut.dropped }, keptDropped: { ...cut.keptDropped } });
        return hint;
      },
    });
    expect(fitted.text.length).toBeLessThanOrEqual(1_500);
    const parsed = JSON.parse(fitted.text);
    const positions = ids(parsed).map(index);
    expect(positions[0]).toBe(0);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(parsed._truncated).toEqual({ data: 100 - positions.length });
    expect(parsed._hint).toBe(hint);
    expect(cuts.at(-1)!.dropped).toEqual(parsed._truncated);
    expect(cuts.at(-1)!.keptDropped.data).toBeGreaterThan(0);
  });

  it("tells the hint nothing was kept against the rule when the kept items fit", () => {
    let last: { keptDropped: Readonly<Record<string, number>> } | undefined;
    fitToBudget({ data: rows }, 3_000, {
      keep: () => new Set([98]),
      hint: (cut) => {
        last = cut;
        return hint;
      },
    });
    expect(last!.keptDropped).toEqual({});
  });

  it("tells the hint when nothing of the result could be returned", () => {
    const seen: boolean[] = [];
    const wide = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i]));
    const fitted = fitToBudget(wide, 300, {
      hint: (cut) => {
        seen.push(cut.returned);
        return hint;
      },
    });
    expect(JSON.parse(fitted.text)._hint).toMatch(/too large to return even in part/);
    expect(seen.at(-1)).toBe(false);
    expect(seen.slice(0, -1).every(Boolean)).toBe(true);
  });

  it("gives the hint no dropped paths when only strings were cut", () => {
    let last: { dropped: Readonly<Record<string, number>> } | undefined;
    const fitted = fitToBudget({ input: "y".repeat(DEFAULT_MAX_VALUE_CHARS + 500) }, 10_300, {
      hint: (cut) => {
        last = cut;
        return hint;
      },
    });
    expect(JSON.parse(fitted.text)._hint).toBe(hint);
    expect(last!.dropped).toEqual({});
  });

  it("cuts exactly as before when the rule keeps nothing", () => {
    const value = { data: rows, tags: ["a"], next_cursor: "abc" };
    const plain = fitToBudget(value, 3_000, { hint });
    for (const keep of [() => undefined, () => new Set<number>()]) {
      expect(fitToBudget(value, 3_000, { hint, keep })).toEqual(plain);
    }
  });
});
