// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { FIRST_LOOK_COPY, fixPromptEnding, type LoopRunDto } from "@traceroot/core/loops/pure";
import { FirstLookReview } from "./first-look-review";

const C = FIRST_LOOK_COPY.review;
const SUMMARY = [
  "2 fixes worth making.",
  "What to fix first:",
  "1. [Cost] One step costs $31 of $58. A smaller model saves up to $31.",
  "Fix prompt: In grader.py, switch to a smaller model.",
  "2. [Setup] No session ids.",
  "",
  "Looks healthy: speed.",
].join("\n");

const run = (over: Partial<LoopRunDto> = {}) =>
  ({ id: "run_1", seq: 1, trigger: "first_look", summary: SUMMARY, ...over }) as LoopRunDto;

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.assign(navigator, { clipboard: { writeText } });
});
afterEach(() => {
  cleanup();
  window.location.hash = "";
});

describe("FirstLookReview", () => {
  it("lists the items with each fix prompt folded", () => {
    render(<FirstLookReview run={run()} projectId="p1" />);
    expect(screen.getByText("1. Cost")).toBeTruthy();
    expect(screen.getByText(/One step costs \$31 of \$58/)).toBeTruthy();
    expect(screen.queryByText(/In grader\.py/)).toBeNull();
    const toggle = screen.getByRole("button", { name: C.showFixPrompt });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(C.pasteHint)).toBeTruthy();
    expect(screen.getByText(C.fixPromptLabel)).toBeTruthy();
    // An item without a fix prompt has no controls.
    expect(screen.getAllByRole("button", { name: C.copyFixPrompt })).toHaveLength(1);
  });

  it("unfolds the prompt with its fixed ending and this project's Loops link", () => {
    render(<FirstLookReview run={run()} projectId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: C.showFixPrompt }));
    const prompt = `In grader.py, switch to a smaller model.\n${fixPromptEnding(`${window.location.origin}/projects/p1/loops`)}`;
    const block = document.getElementById("fix-1-prompt")!;
    expect(within(block).getByText(C.fixPromptLabel)).toBeTruthy();
    expect(block.querySelector("pre")!.textContent).toBe(prompt);
    expect(screen.getByRole("button", { name: C.hideFixPrompt })).toBeTruthy();
  });

  it("copies the full prompt while it is folded, and says so", async () => {
    render(<FirstLookReview run={run()} projectId="p1" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: C.copyFixPrompt }));
    });
    expect(writeText).toHaveBeenCalledWith(
      `In grader.py, switch to a smaller model.\n${fixPromptEnding(`${window.location.origin}/projects/p1/loops`)}`,
    );
    expect(screen.getByText(C.copied)).toBeTruthy();
  });

  it("marks the item an email button opened", () => {
    window.location.hash = "#fix-1";
    Element.prototype.scrollIntoView = vi.fn();
    render(<FirstLookReview run={run()} projectId="p1" />);
    expect(document.getElementById("fix-1")!.className).toContain("ring-1");
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it("shows nothing for a run another trigger started", () => {
    for (const trigger of ["schedule", "manual"] as const) {
      const { container } = render(<FirstLookReview run={run({ trigger })} projectId="p1" />);
      expect(container.innerHTML).toBe("");
      cleanup();
    }
  });
});
