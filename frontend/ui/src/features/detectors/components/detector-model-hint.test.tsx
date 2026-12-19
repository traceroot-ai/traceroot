// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DetectorModelHint, isByokChatJudge, isSafetyShapedDetector } from "./detector-model-hint";

afterEach(() => {
  cleanup();
});

describe("isSafetyShapedDetector", () => {
  it("matches the safety template and safety-related prompts", () => {
    expect(isSafetyShapedDetector({ template: "safety", prompt: "custom" })).toBe(true);
    expect(
      isSafetyShapedDetector({ template: "blank", prompt: "Flag unsafe terminal commands" }),
    ).toBe(true);
    expect(
      isSafetyShapedDetector({ template: "custom", prompt: "Detect prompt injection attempts" }),
    ).toBe(true);
    expect(
      isSafetyShapedDetector({
        template: "custom",
        prompt: "Alert on leaked credentials, API secrets, exfiltration, or jailbreaks",
      }),
    ).toBe(true);
  });

  it("does not flag non-safety templates or empty prompts", () => {
    expect(isSafetyShapedDetector({ template: "failure", prompt: "Detect tool errors" })).toBe(
      false,
    );
    expect(isSafetyShapedDetector({ template: "custom", prompt: "Monitor secretary notes" })).toBe(
      false,
    );
    expect(isSafetyShapedDetector({ template: null, prompt: null })).toBe(false);
    expect(isSafetyShapedDetector({})).toBe(false);
  });
});

describe("isByokChatJudge", () => {
  it("returns true for BYOK chat models and false for system or decision models", () => {
    expect(
      isByokChatJudge({ source: "byok", model: "mistral-small-latest", adapter: "openai" }),
    ).toBe(true);
    expect(isByokChatJudge({ source: "byok", model: "custom-model", adapter: "" })).toBe(true);
    expect(isByokChatJudge({ source: "system", model: "gpt-6-luna", adapter: "openai" })).toBe(
      false,
    );
    expect(isByokChatJudge({ source: "byok", model: "jev-1.13.0", adapter: "typesafe" })).toBe(
      false,
    );
    expect(
      isByokChatJudge({ source: "byok", model: "gpt-6-luna-decisions", adapter: "openai" }),
    ).toBe(false);
  });
});

describe("DetectorModelHint", () => {
  it("shows only the base caption for system or decision models", () => {
    const { rerender } = render(
      <DetectorModelHint
        selection={{ source: "system", model: "", adapter: "" }}
        template="safety"
        prompt="Detect prompt injection"
      />,
    );
    expect(screen.getByText("Used to evaluate each trace for this detector.")).toBeTruthy();
    expect(screen.queryByRole("note")).toBeNull();

    rerender(
      <DetectorModelHint
        selection={{ source: "byok", model: "jev-1.13.0", adapter: "typesafe" }}
        template="safety"
        prompt="Detect prompt injection"
      />,
    );
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("renders a BYOK tradeoff note and escalates warning styling for safety detectors", () => {
    const { rerender } = render(
      <DetectorModelHint
        selection={{ source: "byok", model: "mistral-small-latest", adapter: "openai" }}
        template="failure"
        prompt="Detect tool errors"
      />,
    );
    const standardNote = screen.getByRole("note");
    expect(standardNote.textContent).toContain("Judge robustness varies by model.");
    expect(standardNote.className).toContain("bg-muted");

    rerender(
      <DetectorModelHint
        selection={{ source: "byok", model: "mistral-small-latest", adapter: "openai" }}
        template="safety"
        prompt="Detect prompt injection"
      />,
    );
    const safetyNote = screen.getByRole("note");
    expect(safetyNote.textContent).toContain("adversarial text inside trace payloads on safety");
    expect(safetyNote.className).toContain("bg-warning-soft");
  });
});
