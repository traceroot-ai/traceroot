// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DeleteDetectorDialog } from "./delete-detector-dialog";

afterEach(cleanup);

describe("DeleteDetectorDialog", () => {
  it("clears the confirmation input when Cancel is clicked while staying mounted", () => {
    const onClose = vi.fn();
    const view = render(
      <DeleteDetectorDialog
        detectorName="Latency spikes"
        isOpen={true}
        onClose={onClose}
        onConfirm={vi.fn()}
      />,
    );

    const input = screen.getByPlaceholderText<HTMLInputElement>("Latency spikes");
    fireEvent.change(input, { target: { value: "Latency spikes" } });
    expect((screen.getByRole("button", { name: "Delete" }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    view.rerender(
      <DeleteDetectorDialog
        detectorName="Latency spikes"
        isOpen={false}
        onClose={onClose}
        onConfirm={vi.fn()}
      />,
    );
    view.rerender(
      <DeleteDetectorDialog
        detectorName="Latency spikes"
        isOpen={true}
        onClose={onClose}
        onConfirm={vi.fn()}
      />,
    );

    expect(screen.getByPlaceholderText<HTMLInputElement>("Latency spikes").value).toBe("");
    expect((screen.getByRole("button", { name: "Delete" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
