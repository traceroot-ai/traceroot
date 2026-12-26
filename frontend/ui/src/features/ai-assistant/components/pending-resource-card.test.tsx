// @vitest-environment jsdom
import { describe, expect, it, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PendingResourceCard } from "./pending-resource-card";
import type { ResourceCardModel } from "../lib/resource-card";

afterEach(() => cleanup());

const detectorModel: ResourceCardModel = {
  resourceType: "detector",
  resourceId: "tc1",
  created: true,
  title: "Slow spans",
  meta: ["Detector", "Failure"],
  href: null,
  body: {
    kind: "detector",
    chips: ["sample 25%"],
    prompt: { kind: "standard", templateLabel: "Failure" },
  },
};

describe("PendingResourceCard", () => {
  it("marks the card as proposed and offers nothing to open — the resource does not exist", () => {
    render(<PendingResourceCard model={detectorModel} />);

    expect(screen.getByText("Slow spans")).toBeTruthy();
    expect(screen.getByText("Proposed · Detector · Failure")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText("Reused")).toBeNull();
  });

  it("carries no decision buttons — the composer's approval bar owns the decision", () => {
    render(<PendingResourceCard model={detectorModel} />);

    expect(screen.queryByRole("button", { name: /create/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
    expect(screen.queryByText(/awaiting/i)).toBeNull();
  });

  it("shows the same body and definition the receipt will", () => {
    render(<PendingResourceCard model={detectorModel} />);

    expect(screen.getByText("Uses the standard Failure prompt")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Slow spans" }));
    expect(screen.getByText("sample 25%")).toBeTruthy();
  });

  it("reveals a pending dashboard's description — all its args can offer", () => {
    const dashboardModel: ResourceCardModel = {
      resourceType: "dashboard",
      resourceId: "tc2",
      created: true,
      title: "Latency overview",
      description: "Where the time goes",
      meta: ["Dashboard"],
      href: null,
      body: { kind: "dashboard", tiles: [] },
    };
    render(<PendingResourceCard model={dashboardModel} />);

    fireEvent.click(screen.getByRole("button", { name: "Latency overview" }));
    expect(screen.getByText("Where the time goes")).toBeTruthy();
    expect(screen.getByText("Proposed · Dashboard")).toBeTruthy();
  });
});

describe("PendingResourceCard — a proposed test case", () => {
  it("draws a supplied expected answer with its spaces kept on screen", () => {
    render(
      <PendingResourceCard
        model={{
          resourceType: "test_case",
          resourceId: "tc4",
          created: true,
          title: "support-golden",
          meta: ["Test case"],
          href: null,
          body: {
            kind: "receipt",
            rows: [
              { label: "trace", value: "t1" },
              { label: "expected", value: "“  Refund issued ”", verbatim: true },
            ],
          },
        }}
      />,
    );
    // No normalizer: the default one would collapse the two leading spaces.
    const supplied = screen.getByText("“  Refund issued ”", { normalizer: (text) => text });
    expect(supplied.className).toContain("whitespace-pre-wrap");
    // Other rows wrap as before.
    expect(screen.getByText("t1").className).not.toContain("whitespace-pre-wrap");
  });
});

describe("PendingResourceCard — a proposed delete", () => {
  it("renders the destructive card with the reason, marked proposed and with nothing to open", () => {
    const { container } = render(
      <PendingResourceCard
        model={{
          resourceType: "detector",
          resourceId: "tc3",
          created: true,
          title: "Timeouts",
          meta: ["Detector", "Failure"],
          href: null,
          destructive: true,
          definitionOpen: true,
          body: {
            kind: "delete",
            reason: "the user asked to remove it",
            cascade: null,
            chips: ["sample 25%"],
          },
        }}
      />,
    );
    expect(screen.getByText("Timeouts")).toBeTruthy();
    expect(screen.getByText("“the user asked to remove it”")).toBeTruthy();
    expect(screen.getByText("sample 25%")).toBeTruthy();
    expect(screen.getByText("Proposed · Detector · Failure")).toBeTruthy();
    expect(container.firstElementChild?.className).toContain("border-destructive");
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: /delete|skip/i })).toBeNull();
  });
});
