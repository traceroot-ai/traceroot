// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureRun } from "../__tests__/paired-fixture";
import { PairPicker } from "./pair-picker";

const LONG = "candidate-v2 with a much longer version name";
const runs = [
  { run: fixtureRun("run-1", 1, "baseline-v1", "2026-11-01T10:00:00.000Z"), results: [] },
  { run: fixtureRun("run-2", 2, LONG, "2026-11-02T10:00:00.000Z"), results: [] },
];

afterEach(cleanup);

function renderPicker() {
  render(
    <PairPicker
      runs={runs}
      pair={["run-1", "run-2"]}
      tagOf={(id) => (id === "run-1" ? "#1" : "#2")}
      dotFor={() => "bg-muted"}
      onChange={() => {}}
    />,
  );
}

describe("PairPicker", () => {
  it("names the whole run on hover, since a long name doesn't fit the picker", () => {
    renderPicker();
    expect(screen.getByRole("combobox", { name: "Candidate run" }).getAttribute("title")).toBe(
      `#2 ${LONG}`,
    );
    expect(screen.getByRole("combobox", { name: "Baseline run" }).getAttribute("title")).toBe(
      "#1 baseline-v1",
    );
  });

  it("lets the picked run's name shrink to the picker, so it ends in an ellipsis", () => {
    renderPicker();
    const trigger = screen.getByRole("combobox", { name: "Candidate run" });
    const label = trigger.querySelector(".truncate");
    expect(label?.textContent).toBe(`#2 ${LONG}`);
    // Radix's value box takes no class of its own, so the picker styles it: a plain block
    // that can shrink, not the trigger's line-clamp box, which keeps the name's full width
    // and cuts it off mid-letter. The boxes inside it can shrink too.
    const classes = trigger.className.split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining(["[&>span]:line-clamp-none", "[&>span]:min-w-0"]),
    );
    expect(classes).not.toContain("[&>span]:line-clamp-1");
    expect(label?.parentElement?.className).toContain("min-w-0");
  });
});
