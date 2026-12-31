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

vi.mock("@/lib/api", () => ({ createProject: vi.fn() }));

import { CreateProjectDialog } from "./CreateProjectDialog";

afterEach(() => {
  cleanup();
  mocks.isPending = false;
  mocks.isError = false;
  mocks.error = null;
  mocks.reset.mockClear();
});

describe("CreateProjectDialog focus", () => {
  it("autofocuses the name input when opened", () => {
    render(<CreateProjectDialog workspaceId="ws-1" open={true} onOpenChange={vi.fn()} />);
    const input = document.querySelector('input[placeholder="Project name"]');
    expect(document.activeElement).toBe(input);
  });

  it("clears input and mutation error when closed and reopened", () => {
    mocks.isError = true;
    mocks.error = new Error("Project already exists");
    render(<CreateProjectDialog workspaceId="ws-1" />);

    fireEvent.click(screen.getByRole("button", { name: /new project/i }));
    const input = screen.getByPlaceholderText<HTMLInputElement>("Project name");
    fireEvent.change(input, { target: { value: "dup" } });
    expect(screen.getByText("Project already exists")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.reset).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /new project/i }));
    expect(screen.getByPlaceholderText<HTMLInputElement>("Project name").value).toBe("");
    expect(screen.queryByText("Project already exists")).toBeNull();
  });

  it("resets when a controlled parent closes it", () => {
    const { rerender } = render(<CreateProjectDialog workspaceId="ws-1" open={true} />);
    const placeholder = "Project name";
    fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value: "dup" } });

    rerender(<CreateProjectDialog workspaceId="ws-1" open={false} />);
    rerender(<CreateProjectDialog workspaceId="ws-1" open={true} />);

    expect(screen.getByPlaceholderText<HTMLInputElement>(placeholder).value).toBe("");
    expect(mocks.reset).toHaveBeenCalledTimes(1);
  });

  it("cannot be dismissed while the create request is pending", () => {
    mocks.isPending = true;
    const onOpenChange = vi.fn();
    render(<CreateProjectDialog workspaceId="ws-1" open={true} onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
