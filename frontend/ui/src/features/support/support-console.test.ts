import { describe, expect, it } from "vitest";
import { parseInitialPage } from "./support-console";

describe("parseInitialPage", () => {
  it.each([
    [null, 1],
    ["", 1],
    ["abc", 1],
    ["0", 1],
    ["-2", 1],
    ["1.5", 1],
    ["Infinity", 1],
    ["-Infinity", 1],
    ["1e309", 1],
    ["1e20", 1],
    ["NaN", 1],
    ["1", 1],
    ["3", 3],
    ["42", 42],
    ["100000", 100000],
    ["100001", 1],
  ])("parses %j as %i", (raw, expected) => {
    expect(parseInitialPage(raw)).toBe(expected);
  });
});
