import { describe, it, expect } from "vitest";
import { diffLinesDetailed, lcsAlign, markChangedWords, normalizeForDiff } from "./line-diff";

const diff = (before: string, after: string) => diffLinesDetailed(before, after).lines;
/** Two stored values as the comparison view diffs them: each normalized once, then diffed. */
const diffValues = (before: string, after: string) =>
  diff(normalizeForDiff(before), normalizeForDiff(after));

describe("diffLinesDetailed", () => {
  it("marks changed lines add/remove and keeps unchanged as context", () => {
    expect(diff("a\nb\nc", "a\nB\nc")).toEqual([
      { type: "context", text: "a" },
      { type: "remove", text: "b" },
      { type: "add", text: "B" },
      { type: "context", text: "c" },
    ]);
  });

  it("handles pure additions and removals", () => {
    expect(diff("a", "a\nb")).toEqual([
      { type: "context", text: "a" },
      { type: "add", text: "b" },
    ]);
    expect(diff("a\nb", "a")).toEqual([
      { type: "context", text: "a" },
      { type: "remove", text: "b" },
    ]);
  });

  it("does not invent an empty line when a value is added or removed", () => {
    expect(diff("", "first\nsecond")).toEqual([
      { type: "add", text: "first" },
      { type: "add", text: "second" },
    ]);
    expect(diff("first\nsecond", "")).toEqual([
      { type: "remove", text: "first" },
      { type: "remove", text: "second" },
    ]);
    expect(diff("", "")).toEqual([]);
    // A newline still contains real empty lines.
    expect(diff("", "\n")).toEqual([
      { type: "add", text: "" },
      { type: "add", text: "" },
    ]);
  });

  it("treats Windows line endings like Unix ones", () => {
    expect(diff("a\r\nb", "a\nb").every((l) => l.type === "context")).toBe(true);
  });

  it("compares the text it is given, without decoding it again", () => {
    expect(diff("1.50", "1.5")).toEqual([
      { type: "remove", text: "1.50" },
      { type: "add", text: "1.5" },
    ]);
    expect(diff('"quoted"', "quoted")).toEqual([
      { type: "remove", text: '"quoted"' },
      { type: "add", text: "quoted" },
    ]);
  });

  it("falls back to a whole-value replace when the outputs are too large to align", () => {
    const a = Array.from({ length: 1500 }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: 1500 }, (_, i) => `b${i}`).join("\n");
    const { lines, truncated } = diffLinesDetailed(a, b);
    expect(truncated).toBe(true);
    expect(lines.slice(0, 1500).every((l) => l.type === "remove")).toBe(true);
    expect(lines.slice(1500).every((l) => l.type === "add")).toBe(true);
    // Identical large values still read as unchanged.
    expect(diffLinesDetailed(a, a)).toEqual({
      lines: a.split("\n").map((text) => ({ type: "context", text })),
      truncated: false,
    });
  });
});

describe("normalized values, diffed", () => {
  it("pretty-prints JSON so a structured value diffs line by line", () => {
    expect(diffValues('{"route":"billing","id":1}', '{"id":1,"route":"technical"}')).toEqual([
      { type: "context", text: "{" },
      { type: "context", text: '  "id": 1,' },
      { type: "remove", text: '  "route": "billing"' },
      { type: "add", text: '  "route": "technical"' },
      { type: "context", text: "}" },
    ]);
  });

  it("does not diff two objects that differ only in key order or spacing", () => {
    const d = diffValues('{"a":1,"b":{"y":2,"x":1}}', '{\n  "b": {"x": 1, "y": 2},\n  "a": 1\n}');
    expect(d.every((l) => l.type === "context")).toBe(true);
  });

  it("does not diff a double-encoded JSON string against the raw object", () => {
    const raw = '{"a":1,"b":2}';
    expect(diffValues(JSON.stringify(raw), raw).every((l) => l.type === "context")).toBe(true);
  });

  it("reads a JSON-encoded string as its text, so stored and plain text agree", () => {
    expect(diffValues(JSON.stringify("line one\nline two"), "line one\nline two")).toEqual([
      { type: "context", text: "line one" },
      { type: "context", text: "line two" },
    ]);
  });

  it("keeps genuine strings that look like numbers or quotes apart", () => {
    expect(diffValues(JSON.stringify("1.50"), JSON.stringify("1.5"))).toEqual([
      { type: "remove", text: "1.50" },
      { type: "add", text: "1.5" },
    ]);
    expect(diffValues(JSON.stringify('"quoted"'), JSON.stringify("quoted"))).toEqual([
      { type: "remove", text: '"quoted"' },
      { type: "add", text: "quoted" },
    ]);
  });

  it("keeps numbers apart that differ only past what a double holds", () => {
    const [a, b] = ["1234567890123456789", "1234567890123456790"];
    expect(diffValues(a, b)).toEqual([
      { type: "remove", text: a },
      { type: "add", text: b },
    ]);
    expect(diffValues(`{"order_id":${a},"n":1}`, `{"n":1,"order_id":${b}}`)).toEqual([
      { type: "context", text: "{" },
      { type: "context", text: '  "n": 1,' },
      { type: "remove", text: `  "order_id": ${a}` },
      { type: "add", text: `  "order_id": ${b}` },
      { type: "context", text: "}" },
    ]);
    // An SDK sends the string "1.50" as 1.50, with nothing to tell it from the number.
    expect(diffValues("1.50", "1.5")).toEqual([
      { type: "remove", text: "1.50" },
      { type: "add", text: "1.5" },
    ]);
  });
});

describe("normalizeForDiff", () => {
  it("leaves text that isn't JSON alone", () => {
    expect(normalizeForDiff("just text")).toBe("just text");
    expect(normalizeForDiff('{"bad": ')).toBe('{"bad": ');
    expect(normalizeForDiff("68°F")).toBe("68°F");
  });

  it("canonicalizes key order and indents two spaces", () => {
    expect(normalizeForDiff('{"b":2,"a":1}')).toBe('{\n  "a": 1,\n  "b": 2\n}');
  });

  it("preserves array order while sorting object keys", () => {
    expect(normalizeForDiff('[{"b":2,"a":1},3,2,1]')).toBe(
      '[\n  {\n    "a": 1,\n    "b": 2\n  },\n  3,\n  2,\n  1\n]',
    );
  });

  it("shows a JSON-encoded string as its text and other scalars as JSON", () => {
    expect(normalizeForDiff('"hello"')).toBe("hello");
    expect(normalizeForDiff(JSON.stringify("1.50"))).toBe("1.50");
    expect(normalizeForDiff("42")).toBe("42");
    expect(normalizeForDiff("null")).toBe("null");
  });

  it("writes a long number in an object or array with every digit", () => {
    expect(normalizeForDiff("[1234567890123456789,-0.12345678901234567890,1e999]")).toBe(
      "[\n  1234567890123456789,\n  -0.12345678901234567890,\n  1e999\n]",
    );
    // A double-encoded copy reads the same, and numbers a double holds are written as before.
    const raw = '{"id":1234567890123456789,"price":1.50}';
    expect(normalizeForDiff(JSON.stringify(raw))).toBe(normalizeForDiff(raw));
    expect(normalizeForDiff(raw)).toBe('{\n  "id": 1234567890123456789,\n  "price": 1.5\n}');
    // Digits inside a string, escaped quotes included, are text.
    const text = '{"note":"say \\"1234567890123456789\\" twice"}';
    expect(normalizeForDiff(text)).toBe('{\n  "note": "say \\"1234567890123456789\\" twice"\n}');
  });

  it("keeps a string of a null character, # and digits apart from the number", () => {
    const withString = (id: string) => `{"big":12345678901234567890,"id":${id}}`;
    expect(normalizeForDiff(withString('"\\u0000#123"'))).toBe(
      '{\n  "big": 12345678901234567890,\n  "id": "\\u0000#123"\n}',
    );
    expect(normalizeForDiff('{"id":"\\u0000#123"}')).not.toBe(normalizeForDiff('{"id":123}'));
  });

  it("never reads a stored string as a kept number, whatever the string", () => {
    for (const text of ["#123", "##123", "\u0000#123", "\u0000\u0000#123", "i#123", 'a"#123']) {
      const value = { big: 1, id: text };
      const stored = JSON.stringify(value).replace("1", "12345678901234567890");
      expect(normalizeForDiff(stored)).toBe(
        `{\n  "big": 12345678901234567890,\n  "id": ${JSON.stringify(text)}\n}`,
      );
    }
    // The same string, its # written as an escape.
    expect(normalizeForDiff('{"big":12345678901234567890,"id":"\\u0023123"}')).toContain(
      '"id": "#123"',
    );
  });

  it("normalizes any length of escapes beside a long number", () => {
    const stored = (quotes: number) =>
      `{"id":1234567890123456789,"text":${JSON.stringify('"'.repeat(quotes))}}`;
    expect(normalizeForDiff(stored(500_000))).toContain('"id": 1234567890123456789');
    // Far past what the API stores for a value, it may round the number but never throws.
    expect(normalizeForDiff(stored(6_000_000))).toContain('"id": 1234567890123456');
  });

  it("lists integer-like keys first, in numeric order, whatever order they were stored in", () => {
    const shown = '{\n  "2": 3,\n  "10": 2,\n  "b": 1\n}';
    expect(normalizeForDiff('{"b":1,"10":2,"2":3}')).toBe(shown);
    expect(normalizeForDiff('{"2":3,"b":1,"10":2}')).toBe(shown);
  });

  it("shows a value nested too deep to indent as it was stored", () => {
    const depth = 100_000;
    const stored = '{"a":'.repeat(depth) + "1" + "}".repeat(depth);
    expect(normalizeForDiff(stored)).toBe(stored);
  });
});

describe("markChangedWords", () => {
  const marked = (before: string, after: string) => markChangedWords(diff(before, after));

  it("marks only the reworded words when two JSON replies differ in key order and wording", () => {
    const lines = markChangedWords(
      diffValues(
        '{"route":"billing","reply":"Refund issued to the original card."}',
        '{"reply":"Refund issued to a new card.","route":"billing"}',
      ),
    );
    const changed = lines.filter((l) => l.type !== "context");
    expect(changed.map((l) => [l.type, l.text])).toEqual([
      ["remove", '  "reply": "Refund issued to the original card.",'],
      ["add", '  "reply": "Refund issued to a new card.",'],
    ]);
    const marks = (type: string) =>
      changed
        .find((l) => l.type === type)
        ?.segments?.filter((s) => s.changed)
        .map((s) => s.text);
    expect(marks("remove")).toEqual(["the original"]);
    expect(marks("add")).toEqual(["a new"]);
  });

  it("marks the words that changed inside a changed line, on both sides", () => {
    expect(marked("route billing now", "route technical now")).toEqual([
      {
        type: "remove",
        text: "route billing now",
        segments: [
          { text: "route ", changed: false },
          { text: "billing", changed: true },
          { text: " now", changed: false },
        ],
      },
      {
        type: "add",
        text: "route technical now",
        segments: [
          { text: "route ", changed: false },
          { text: "technical", changed: true },
          { text: " now", changed: false },
        ],
      },
    ]);
  });

  it("joins changed words across the space between them", () => {
    const [removed, added] = marked("a quick brown fox", "a slow red fox");
    expect(removed.segments).toEqual([
      { text: "a ", changed: false },
      { text: "quick brown", changed: true },
      { text: " fox", changed: false },
    ]);
    expect(added.segments?.filter((s) => s.changed).map((s) => s.text)).toEqual(["slow red"]);
  });

  it("marks punctuation on its own, so one added comma is all that reads as new", () => {
    const [removed, added] = marked('    "SSO"', '    "SSO",');
    expect(removed.segments?.some((s) => s.changed)).toBe(false);
    expect(added.segments).toEqual([
      { text: '    "SSO"', changed: false },
      { text: ",", changed: true },
    ]);
  });

  it("marks a whole word when only its accent or vowel sign changed", () => {
    // A vowel sign or an accent stored apart has no width of its own, so a mark on it
    // alone can't be seen.
    const cases: [string, string, string, string][] = [
      ["वह आज आ सकते हैं", "वह आज आ सकता है", "सकते हैं", "सकता है"],
      ["กิน ปู", "กิน ปี", "ปู", "ปี"],
      ["paye\u0301 now", "paye now", "paye\u0301", "paye"],
      // A mark with no letter before it stays a piece of its own.
      ["\u0301x and y", "\u0301x or y", "and", "or"],
    ];
    for (const [before, after, removedMark, addedMark] of cases) {
      const [removed, added] = marked(before, after);
      expect(removed.segments?.filter((s) => s.changed).map((s) => s.text)).toEqual([removedMark]);
      expect(added.segments?.filter((s) => s.changed).map((s) => s.text)).toEqual([addedMark]);
      for (const l of [removed, added]) {
        expect(l.segments?.map((s) => s.text).join("")).toBe(l.text);
      }
    }
  });

  it("keeps an emoji's variation selector with the emoji, not the word after it", () => {
    const [removed, added] = marked("\u2714\uFE0FDone today", "\u2714\uFE0FFinished today");
    expect(removed.segments?.filter((s) => s.changed).map((s) => s.text)).toEqual(["Done"]);
    expect(added.segments?.filter((s) => s.changed).map((s) => s.text)).toEqual(["Finished"]);
  });

  it("pairs the lines of a changed stretch in order, as the two columns show them", () => {
    const lines = marked("a\nfirst one\nsecond one\nz", "a\nfirst two\nsecond two\nthird two\nz");
    const changedWords = lines.map((l) => l.segments?.filter((s) => s.changed).map((s) => s.text));
    expect(lines.map((l) => l.type)).toEqual([
      "context",
      "remove",
      "remove",
      "add",
      "add",
      "add",
      "context",
    ]);
    // Context lines and an added line with no removed line beside it stay whole.
    expect(changedWords).toEqual([
      undefined,
      ["one"],
      ["one"],
      ["two"],
      ["two"],
      undefined,
      undefined,
    ]);
  });

  it("keeps the whole-line marking for lines with nothing in common", () => {
    const lines = marked("Refund issued.", "Escalated to billing");
    expect(lines.every((l) => l.segments === undefined)).toBe(true);
  });

  it("never changes a line's text", () => {
    for (const l of marked("x = f(a, b) // old\nkeep", "x = g(a, c) // new\nkeep")) {
      expect((l.segments ?? [{ text: l.text }]).map((s) => s.text).join("")).toBe(l.text);
    }
  });

  it("keeps the whole-line marking for lines too long to compare word by word", () => {
    const line = (prefix: string) =>
      Array.from({ length: 3000 }, (_, i) => (i % 2 ? "same" : `${prefix}${i}`)).join(" ");
    const long = marked(line("a"), line("b"));
    expect(long.every((l) => l.segments === undefined)).toBe(true);
    // A shorter pair of the same shape is still compared.
    const short = marked(line("a").slice(0, 400), line("b").slice(0, 400));
    expect(short.every((l) => l.segments !== undefined)).toBe(true);
  });
});

describe("lcsAlign", () => {
  it("pairs repeated elements from the front", () => {
    expect(lcsAlign(["s", "s"], ["s", "s", "s"], 100)).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(lcsAlign(["l", "t", "l", "t", "l"], ["l", "t", "l"], 100)).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
  });

  it("skips what only one side has", () => {
    expect(lcsAlign(["a", "x", "b"], ["a", "b", "y"], 100)).toEqual([
      [0, 0],
      [2, 1],
    ]);
    expect(lcsAlign([], ["a"], 100)).toEqual([]);
  });

  it("gives up past its size limit", () => {
    expect(lcsAlign(["a", "b"], ["a", "b"], 3)).toBeNull();
  });
});
