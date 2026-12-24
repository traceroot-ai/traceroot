import { describe, expect, it } from "vitest";
import { ShownText } from "../shown-text.js";

const LONG = "Your refund for order O-1 was issued to the original card today.";

describe("ShownText", () => {
  it("finds a text shown with other whitespace, and gives back a new one whole", () => {
    const shown = new ShownText();
    shown.addTurn({ text: "Refund\n  issued", span: 1 });
    expect(shown.unshown("Refund issued")).toBeNull();
    expect(shown.unshown("  ")).toBeNull();
    expect(shown.unshown("Refund denied")).toEqual({ text: "Refund denied" });
  });

  it("gives only what a text adds to a turn, and that turn's span", () => {
    const shown = new ShownText();
    shown.addTurn({ text: LONG, span: 4 });
    expect(shown.unshown(`${LONG} (#77)`)).toEqual({ text: "(#77)", beyond: 4 });
    // A turn that holds all of the text shows it.
    expect(shown.unshown(LONG.slice(0, -1))).toBeNull();
  });

  it("looks for overlap in the last 500 turns, and for an equal text in all of them", () => {
    const shown = new ShownText();
    shown.addTurn({ text: LONG, span: 1 });
    for (let i = 0; i < 499; i++) shown.addTurn({ text: `${i}`, span: 2 });
    expect(shown.unshown(`${LONG} (#77)`)).toEqual({ text: "(#77)", beyond: 1 });
    shown.addTurn({ text: "one more", span: 3 });
    expect(shown.unshown(`${LONG} (#77)`)).toEqual({ text: `${LONG} (#77)` });
    expect(shown.unshown(LONG)).toBeNull();
  });
});
