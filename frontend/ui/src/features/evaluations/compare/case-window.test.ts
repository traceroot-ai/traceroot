import { describe, expect, it } from "vitest";
import { groupHeightEstimate, overscanFor, windowIndexes } from "./case-window";

describe("windowIndexes", () => {
  it("draws the cases on screen and the overscan past each edge", () => {
    expect(windowIndexes({ startIndex: 10, endIndex: 12, overscan: 2, count: 100 }, [])).toEqual([
      8, 9, 10, 11, 12, 13, 14,
    ]);
  });

  it("stops at the first and last case", () => {
    expect(windowIndexes({ startIndex: 0, endIndex: 1, overscan: 3, count: 3 }, [])).toEqual([
      0, 1, 2,
    ]);
  });

  it("keeps a case drawn wherever the table scrolls, in table order", () => {
    expect(
      windowIndexes({ startIndex: 10, endIndex: 11, overscan: 1, count: 100 }, [90, 2]),
    ).toEqual([2, 9, 10, 11, 12, 90]);
  });

  it("draws a kept case once, and ignores one the table no longer has", () => {
    expect(
      windowIndexes({ startIndex: 0, endIndex: 1, overscan: 0, count: 5 }, [1, 7, -1]),
    ).toEqual([0, 1]);
  });
});

describe("the window's measures", () => {
  it("draws about twenty lines past each edge, and at least one case", () => {
    expect(overscanFor(2)).toBe(10);
    expect(overscanFor(10)).toBe(2);
    expect(overscanFor(20)).toBe(1);
    expect(overscanFor(40)).toBe(1);
  });

  it("guesses a case's height from its lines until it is measured", () => {
    expect(groupHeightEstimate(20)).toBe(20 * groupHeightEstimate(1));
  });
});
