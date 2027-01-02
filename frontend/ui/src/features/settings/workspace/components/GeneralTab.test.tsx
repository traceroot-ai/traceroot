// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { Role as WorkspaceRole } from "@traceroot/core";

const mocks = vi.hoisted(() => ({
  workspace: {
    id: "w1",
    name: "Acme Corp",
    role: "ADMIN" satisfies WorkspaceRole,
    billingSubscriptionId: null as string | null,
    billingStatus: null as string | null,
  },
  deleteWorkspace: vi.fn<(workspaceId: string) => Promise<void>>().mockResolvedValue(void 0),
  updateWorkspace: vi
    .fn<(workspaceId: string, name: string) => Promise<void>>()
    .mockResolvedValue(void 0),
}));

vi.mock("../hooks", () => ({
  useWorkspace: () => ({ data: mocks.workspace, isLoading: false }),
}));

vi.mock("@/lib/api", () => ({
  updateWorkspace: (workspaceId: string, name: string) => mocks.updateWorkspace(workspaceId, name),
  deleteWorkspace: (workspaceId: string) => mocks.deleteWorkspace(workspaceId),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Role } from "@traceroot/core";
import { SettingsAccessGate } from "../../demo-access";
import { GeneralTab } from "./GeneralTab";

function renderTab() {
  const qc = new QueryClient();
  // Delete section only renders for ADMIN role -- ensure it's set before each render.
  mocks.workspace.role = Role.ADMIN;

  return render(
    <QueryClientProvider client={qc}>
      <GeneralTab workspaceId="w1" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  mocks.deleteWorkspace.mockReset().mockResolvedValue(void 0);
  mocks.updateWorkspace.mockReset().mockResolvedValue(void 0);
});

describe("GeneralTab workspace delete dialog", () => {
  it.each([
    ["sub_1", "active", true],
    ["sub_1", "past_due", true],
    ["sub_1", "incomplete", true],
    ["sub_1", null, true],
    ["sub_1", "canceled", false],
    ["sub_1", "incomplete_expired", false],
    [null, null, false],
  ])("with subscription %s (%s), mentions the cancellation: %s", (id, status, mentioned) => {
    mocks.workspace.billingSubscriptionId = id;
    mocks.workspace.billingStatus = status;
    try {
      renderTab();
      fireEvent.click(screen.getByRole("button", { name: /delete workspace/i }));
      const text = screen.getByRole("dialog").textContent ?? "";
      expect(text.includes("will be canceled and will not renew")).toBe(mentioned);
    } finally {
      mocks.workspace.billingSubscriptionId = null;
      mocks.workspace.billingStatus = null;
    }
  });

  it("saves a changed workspace name and disables saving an empty name", async () => {
    renderTab();
    const input = screen.getByPlaceholderText("Workspace name");
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveProperty("disabled", true);

    fireEvent.change(input, { target: { value: "   " } });
    expect(save).toHaveProperty("disabled", true);

    fireEvent.change(input, { target: { value: "  Renamed Workspace  " } });
    expect(save).toHaveProperty("disabled", false);
    fireEvent.click(save);
    await waitFor(() => {
      expect(mocks.updateWorkspace).toHaveBeenCalledWith("w1", "Renamed Workspace");
    });
  });

  it("disables save and shows progress while a workspace rename is pending", async () => {
    mocks.updateWorkspace.mockReturnValue(new Promise(() => {}));
    renderTab();
    fireEvent.change(screen.getByPlaceholderText("Workspace name"), {
      target: { value: "Renamed Workspace" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Saving..." })).toHaveProperty("disabled", true);
    });
    expect(mocks.updateWorkspace).toHaveBeenCalledTimes(1);
  });

  it("pressing Enter with the exact workspace name triggers delete", async () => {
    renderTab();

    // Open the delete dialog
    fireEvent.click(screen.getByRole("button", { name: /delete workspace/i }));

    const dialog = screen.getByRole("dialog");
    const input = within(dialog).getByPlaceholderText("Workspace name");
    fireEvent.change(input, { target: { value: "Acme Corp" } });

    // Press Enter
    fireEvent.keyDown(input, { key: "Enter" });

    // Verify delete was called
    await waitFor(() => {
      expect(mocks.deleteWorkspace).toHaveBeenCalledWith("w1");
    });
  });

  it("pressing Enter with a non-matching name does not trigger delete", async () => {
    renderTab();

    // Open the delete dialog
    fireEvent.click(screen.getByRole("button", { name: /delete workspace/i }));

    const dialog = screen.getByRole("dialog");
    const input = within(dialog).getByPlaceholderText("Workspace name");
    fireEvent.change(input, { target: { value: "Wrong Name" } });

    // Press Enter
    fireEvent.keyDown(input, { key: "Enter" });

    // Verify delete was NOT called
    expect(mocks.deleteWorkspace).not.toHaveBeenCalled();
  });

  it("pressing Enter while a delete is already pending does not double-submit", async () => {
    // Make deleteWorkspace return a promise that never resolves
    mocks.deleteWorkspace.mockReturnValue(new Promise(() => {}));

    renderTab();

    // Open the delete dialog
    fireEvent.click(screen.getByRole("button", { name: /delete workspace/i }));

    const dialog = screen.getByRole("dialog");
    const input = within(dialog).getByPlaceholderText("Workspace name");
    fireEvent.change(input, { target: { value: "Acme Corp" } });

    // Press Enter twice
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(within(dialog).getByRole("button", { name: /deleting/i })).toHaveProperty(
        "disabled",
        true,
      );
    });
    fireEvent.keyDown(input, { key: "Enter" });

    // Verify delete was called exactly once
    expect(mocks.deleteWorkspace).toHaveBeenCalledTimes(1);
    expect(mocks.deleteWorkspace).toHaveBeenCalledWith("w1");
  });
});

describe("GeneralTab inside the demo viewer read-only gate", () => {
  it("shows the workspace settings but disables every input and button", () => {
    const qc = new QueryClient();
    mocks.workspace.role = Role.VIEWER;
    render(
      <QueryClientProvider client={qc}>
        <SettingsAccessGate access={{ mode: "read-only" }}>
          <GeneralTab workspaceId="w1" />
        </SettingsAccessGate>
      </QueryClientProvider>,
    );

    expect(screen.getByDisplayValue("Acme Corp")).toBeTruthy();
    const controls = [...screen.queryAllByRole("textbox"), ...screen.queryAllByRole("button")];
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) expect(control.matches(":disabled")).toBe(true);
  });
});
