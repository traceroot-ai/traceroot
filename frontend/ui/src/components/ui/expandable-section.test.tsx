// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent } from "@testing-library/react";
import { ExpandableSection } from "./expandable-section";

afterEach(() => cleanup());

describe("ExpandableSection", () => {
  it("renders its children open by default", () => {
    render(
      <ExpandableSection title="Input">
        <p>body</p>
      </ExpandableSection>,
    );
    expect(screen.getByText("Input")).toBeTruthy();
    expect(screen.getByText("body")).toBeTruthy();
  });

  it("starts closed when defaultOpen is false", () => {
    render(
      <ExpandableSection title="Input" defaultOpen={false}>
        <p>body</p>
      </ExpandableSection>,
    );
    expect(screen.queryByText("body")).toBeNull();
  });

  it("toggles the body from the header", () => {
    render(
      <ExpandableSection title="Input">
        <p>body</p>
      </ExpandableSection>,
    );
    const header = screen.getByRole("button", { name: "Input", expanded: true });
    fireEvent.click(header);
    expect(screen.queryByText("body")).toBeNull();
    expect(header.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(header);
    expect(screen.getByText("body")).toBeTruthy();
  });

  it("renders no copy affordance without an onCopy handler", () => {
    render(
      <ExpandableSection title="Input">
        <p>body</p>
      </ExpandableSection>,
    );
    expect(screen.queryByRole("button", { name: "Copy Input" })).toBeNull();
  });

  it("copies without collapsing the section", () => {
    const onCopy = vi.fn();
    render(
      <ExpandableSection title="Input" onCopy={onCopy}>
        <p>body</p>
      </ExpandableSection>,
    );
    const copy = screen.getByRole<HTMLButtonElement>("button", { name: "Copy Input" });
    const header = screen.getByRole("button", { name: "Input", expanded: true });
    expect(header.contains(copy)).toBe(false);
    expect(copy.tagName).toBe("BUTTON");
    expect(copy.tabIndex).toBe(0);
    copy.focus();
    expect(document.activeElement).toBe(copy);
    fireEvent.click(copy);
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("body")).toBeTruthy();
  });

  it("renders a header action whose clicks do not toggle the section", () => {
    const onAction = vi.fn();
    render(
      <ExpandableSection
        title="Input"
        headerAction={
          <button type="button" onClick={onAction}>
            Pretty
          </button>
        }
      >
        <p>body</p>
      </ExpandableSection>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pretty" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(screen.getByText("body")).toBeTruthy();
  });
});
