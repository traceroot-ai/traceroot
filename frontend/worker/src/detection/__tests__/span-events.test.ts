import { describe, expect, it } from "vitest";
import { spanEvents } from "../span-events.js";

const span = (index: number, start: number, end: number, parent?: number) => ({
  line: { index, name: `s${index}`, kind: "SPAN", status: "OK", parent },
  start,
  end,
});

/** `+n` for the start of span n, `-n` for its end. */
const order = (spans: ReturnType<typeof span>[]) =>
  spanEvents(spans).map((event) => `${event.end ? "-" : "+"}${event.span.line.index}`);

describe("spanEvents", () => {
  it("orders starts and ends by time", () => {
    expect(order([span(1, 0, 10), span(2, 1, 5), span(3, 2, 8)])).toEqual([
      "+1",
      "+2",
      "+3",
      "-2",
      "-3",
      "-1",
    ]);
  });

  it("at one instant, ends spans before starting others, the child before its parent", () => {
    expect(order([span(1, 0, 5), span(2, 1, 5, 1), span(3, 5, 5), span(4, 5, 6)])).toEqual([
      "+1",
      "+2",
      "-2",
      "-1",
      "+3",
      "-3",
      "+4",
      "-4",
    ]);
  });

  it("follows the span tree when a span has no time", () => {
    expect(
      order([span(1, 0, 1), span(2, 5, 6, 1), span(3, NaN, NaN, 2), span(4, 2, 3, 1)]),
    ).toEqual(["+1", "+2", "+3", "-3", "-2", "+4", "-4", "-1"]);
  });

  it("reads every span once when parents loop", () => {
    expect(order([span(1, NaN, NaN, 2), span(2, NaN, NaN, 1), span(3, NaN, NaN, 3)])).toEqual([
      "+3",
      "-3",
      "+1",
      "+2",
      "-2",
      "-1",
    ]);
  });
});
