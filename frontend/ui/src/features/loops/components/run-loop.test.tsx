// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, fireEvent } from "@testing-library/react";

import {
  LOOP_RUN_IN_PROGRESS,
  LOOP_RUN_PAUSED,
  LOOP_RUN_PLAN_BLOCKED,
} from "@traceroot/core/loops/pure";
import { RunLoop } from "./run-loop";

const onRun = vi.fn();
const base = { onRun, isPending: false };

afterEach(() => {
  cleanup();
  onRun.mockReset();
});

describe("RunLoop", () => {
  it("queues a run on click", () => {
    render(<RunLoop {...base} active={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it("is disabled, and says why, while a run is queued or running", () => {
    render(<RunLoop {...base} active={true} />);
    const button = screen.getByRole("button", { name: "Run queued" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.title).toBe(LOOP_RUN_IN_PROGRESS);
  });

  it("is disabled, and says why, when the plan's loop runs are used up", () => {
    render(<RunLoop {...base} active={false} planBlocked />);
    const button = screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.title).toBe(LOOP_RUN_PLAN_BLOCKED);
    fireEvent.click(button);
    expect(onRun).not.toHaveBeenCalled();
  });

  it("is disabled, and says why, while the loop is paused", () => {
    render(<RunLoop {...base} active={false} paused />);
    const button = screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.title).toBe(LOOP_RUN_PAUSED);
  });

  it("says Running once the active run has started", () => {
    render(<RunLoop {...base} active running />);
    const button = screen.getByRole("button", { name: "Running..." }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.title).toBe(LOOP_RUN_IN_PROGRESS);
    expect(screen.queryByRole("button", { name: "Run queued" })).toBeNull();
  });

  it("names an active run before the plan or a pause", () => {
    render(<RunLoop {...base} active planBlocked paused />);
    expect(screen.getByRole("button", { name: "Run queued" }).parentElement?.title).toBe(
      LOOP_RUN_IN_PROGRESS,
    );
  });

  it("names a pause before the plan, as the run route does", () => {
    render(<RunLoop {...base} active={false} planBlocked paused />);
    expect(screen.getByRole("button", { name: "Run now" }).parentElement?.title).toBe(
      LOOP_RUN_PAUSED,
    );
  });

  it("has no reason when it can run", () => {
    render(<RunLoop {...base} active={false} planBlocked={false} paused={false} />);
    const button = screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.parentElement?.hasAttribute("title")).toBe(false);
  });

  it("uses the accessible primary-ink label", () => {
    render(<RunLoop {...base} active={false} />);
    const button = screen.getByRole("button", { name: "Run now" });
    expect(button.className).toContain("text-primary-ink");
  });

  it("is disabled while the request is in flight", () => {
    render(<RunLoop {...base} isPending active={false} />);
    expect((screen.getByRole("button", { name: "Run queued" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
