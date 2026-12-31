// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, fireEvent, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  reset: vi.fn(() => {
    mocks.isError = false;
    mocks.error = null;
  }),
  isPending: false,
  isError: false,
  error: null as Error | null,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({
    mutate: mocks.mutate,
    reset: mocks.reset,
    isPending: mocks.isPending,
    isError: mocks.isError,
    error: mocks.error,
  }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock("@/lib/api", () => ({ createWorkspace: vi.fn() }));

import { CreateWorkspaceDialog } from "./CreateWorkspaceDialog";

afterEach(() => {
  cleanup();
  mocks.isPending = false;
  mocks.isError = false;
  mocks.error = null;
  mocks.reset.mockClear();
});

describe("CreateWorkspaceDialog focus", () => {
  it("autofocuses the name input when opened", () => {
    render(<CreateWorkspaceDialog open={true} onOpenChange={vi.fn()} />);
    const input = document.querySelector('input[placeholder="Workspace name"]');
    expect(document.activeElement).toBe(input);
  });

  it("clears input and mutation error when closed and reopened", () => {
    mocks.isError = true;
    mocks.error = new Error("Workspace already exists");
    render(<CreateWorkspaceDialog />);

    fireEvent.click(screen.getByRole("button", { name: /new workspace/i }));
    const input = screen.getByPlaceholderText<HTMLInputElement>("Workspace name");
    fireEvent.change(input, { target: { value: "dup" } });
    expect(screen.getByText("Workspace already exists")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.reset).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /new workspace/i }));
    expect(screen.getByPlaceholderText<HTMLInputElement>("Workspace name").value).toBe("");
    expect(screen.queryByText("Workspace already exists")).toBeNull();
  });

  it("resets when a controlled parent closes it", () => {
    const { rerender } = render(<CreateWorkspaceDialog open={true} />);
    const placeholder = "Workspace name";
    fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value: "dup" } });

    rerender(<CreateWorkspaceDialog open={false} />);
    rerender(<CreateWorkspaceDialog open={true} />);

    expect(screen.getByPlaceholderText<HTMLInputElement>(placeholder).value).toBe("");
    expect(mocks.reset).toHaveBeenCalledTimes(1);
  });

  it("cannot be dismissed while the create request is pending", () => {
    mocks.isPending = true;
    const onOpenChange = vi.fn();
    render(<CreateWorkspaceDialog open={true} onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
