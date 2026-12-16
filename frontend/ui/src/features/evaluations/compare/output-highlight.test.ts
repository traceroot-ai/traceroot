import { describe, expect, it } from "vitest";
import { changedWords } from "./output-highlight";

const marked = (segments: ReturnType<typeof changedWords>) =>
  segments?.filter((s) => s.changed).map((s) => s.text.trim()) ?? null;

describe("changedWords", () => {
  it("marks the words of an output that differ from the reference's", () => {
    const segments = changedWords(
      "Refunds are available within 30 days.",
      "Refunds are available within 14 days.",
    );
    expect(segments?.map((s) => s.text).join("")).toBe("Refunds are available within 30 days.");
    expect(marked(segments)).toEqual(["30"]);
  });

  it("marks the output as it is shown, trimmed", () => {
    const segments = changedWords("  Escalate to billing.\n", "Escalate to support.");
    expect(segments?.map((s) => s.text).join("")).toBe("Escalate to billing.");
    expect(marked(segments)).toEqual(["billing"]);
  });

  it("marks the whole output when it shares no word with the reference", () => {
    expect(changedWords("account_management", "billing")).toEqual([
      { text: "account_management", changed: true },
    ]);
    expect(changedWords("billing", "")).toEqual([{ text: "billing", changed: true }]);
  });

  it("stops past what a cell can show, so a long output stays cheap to mark", () => {
    const words = (word: string) => Array.from({ length: 500 }, (_, i) => `${word}${i}`).join(" ");
    const segments = changedWords(words("new"), words("old"))!;
    const text = segments.map((s) => s.text).join("");
    // 60 words and the spaces after them, with the text left as it is.
    expect(text.trim().split(" ")).toHaveLength(60);
    expect(words("new").startsWith(text)).toBe(true);
  });

  it("marks nothing when the change is past what a cell can show", () => {
    const start = "The refund policy covers it. ".repeat(20);
    expect(changedWords(`${start}Approved.`, `${start}Denied.`)).toBeNull();
  });

  it("finds the output further into the reference when it drops the reference's start", () => {
    const rest = Array.from({ length: 80 }, (_, i) => `kept${i}`).join(" ");
    const intro = Array.from({ length: 60 }, (_, i) => `intro${i}`).join(" ");
    expect(changedWords(rest, `${intro} ${rest}`)).toBeNull();
    expect(marked(changedWords(`Now ${rest}`, `${intro} ${rest}`))).toEqual(["Now"]);
  });

  it("marks a long output with few spaces as it does any other", () => {
    const rest = "请联系客服团队，我们会尽快回复。".repeat(30);
    expect(marked(changedWords(`回答: 不接受，${rest}`, `回答: 接受，${rest}`))).toEqual([
      "不接受",
    ]);
    const ids = Array.from({ length: 200 }, (_, i) => 5000 + i).join(",");
    expect(marked(changedWords(`Tickets: 4001,${ids}`, `Tickets: 4003,${ids}`))).toEqual(["4001"]);
    const record = (status: string) =>
      `{"kind":"refund request","status":"${status}","ids":[${ids}]}`;
    expect(marked(changedWords(record("approved"), record("denied")))).toEqual(["approved"]);
  });

  it("keeps the output's own spaces, so the marks lie on the words they mark", () => {
    // Ideographic and no-break spaces, which a cell doesn't collapse, and an indent.
    for (const output of [
      "東京\u3000大阪 は 30 日",
      "Total:\u00a0\u00a0 30 days",
      "Plan:\n    30 days",
    ]) {
      const segments = changedWords(output, output.replace("30", "14"));
      expect(segments?.map((s) => s.text).join("")).toBe(output);
      expect(marked(segments)).toEqual(["30"]);
    }
  });

  it("marks nothing when the two read the same, a reformat included", () => {
    expect(changedWords("Same answer.", "Same answer.")).toBeNull();
    expect(changedWords('{"b": 1, "a": 2}', '{"a":2,"b":1}')).toBeNull();
  });

  it("marks nothing without a reference or an output", () => {
    expect(changedWords("An answer.", null)).toBeNull();
    expect(changedWords("An answer.", undefined)).toBeNull();
    expect(changedWords("   ", "An answer.")).toBeNull();
  });
});
