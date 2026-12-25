// @vitest-environment jsdom
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TryTraceAgain } from "./try-trace-again";

afterEach(cleanup);

describe("TryTraceAgain", () => {
  it("checks again when pressed", () => {
    const refetch = vi.fn();
    render(<TryTraceAgain trace={{ isFetching: false, refetch }} />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("stays focusable while it checks, and ignores presses meanwhile", () => {
    const refetch = vi.fn();
    render(<TryTraceAgain trace={{ isFetching: true, refetch }} />);
    const button = screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: "Enter" });
    expect(refetch).not.toHaveBeenCalled();
  });

  it("hands focus on when it goes while focused, and leaves it alone otherwise", () => {
    function Host({ shown }: { shown: boolean }) {
      const target = React.useRef<HTMLDivElement>(null);
      return (
        <div ref={target} tabIndex={-1} data-testid="target">
          {shown && (
            <TryTraceAgain trace={{ isFetching: false, refetch: vi.fn() }} focusAfter={target} />
          )}
          <input aria-label="elsewhere" />
        </div>
      );
    }
    const { rerender } = render(<Host shown />);
    screen.getByRole("button", { name: "Try again" }).focus();
    rerender(<Host shown={false} />);
    expect(document.activeElement).toBe(screen.getByTestId("target"));

    rerender(<Host shown />);
    const elsewhere = screen.getByRole("textbox", { name: "elsewhere" });
    elsewhere.focus();
    rerender(<Host shown={false} />);
    expect(document.activeElement).toBe(elsewhere);
  });
});
