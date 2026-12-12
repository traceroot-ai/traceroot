// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, fireEvent, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  project: {
    workspace_id: "w1",
    alert_emails: [] as string[],
    alert_window: "10m",
  } as any,
  updateProject: vi.fn().mockResolvedValue({}),
  slack: { data: undefined, isLoading: false, isError: false } as any,
}));

vi.mock("@/features/projects/hooks", () => ({
  useProject: () => ({ data: mocks.project, isLoading: false }),
}));
vi.mock("@/lib/api", () => ({
  updateProject: (...a: any[]) => mocks.updateProject(...a),
  getSignalWebhook: () => Promise.resolve({ enabled: false, url: null, secret_last4: null }),
  saveSignalWebhook: vi.fn(),
  deleteSignalWebhook: vi.fn(),
  testSignalWebhook: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock("@/features/integrations/hooks/useSlackIntegration", () => ({
  useSlackStatus: () => mocks.slack,
}));

// Radix Select renders through a portal and is flaky in jsdom; mock it to a
// native <select> so we can drive the onValueChange path directly.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (v: string) => void;
    children: React.ReactNode;
  }) => (
    <select
      aria-label="window"
      role="combobox"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "@/lib/api/errors";
import { NotificationsTab } from "./NotificationsTab";

function renderTab() {
  const qc = new QueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <NotificationsTab projectId="p1" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  mocks.updateProject.mockReset().mockResolvedValue({});
  mocks.project.alert_window = "10m";
  mocks.project.alert_emails = [];
  mocks.slack = { data: undefined, isLoading: false, isError: false };
});

describe("NotificationsTab Slack status", () => {
  it("shows a loading state instead of Connect while the status loads", () => {
    mocks.slack = { data: undefined, isLoading: true, isError: false };
    renderTab();
    expect(screen.getByRole("status").textContent).toContain("Loading Slack status...");
    expect(screen.queryByRole("link", { name: "Connect" })).toBeNull();
  });

  it("shows an error instead of Connect when the status fails", () => {
    mocks.slack = { data: undefined, isLoading: false, isError: true };
    renderTab();
    expect(screen.getByText("Couldn't load Slack status. Try refreshing the page.")).toBeTruthy();
    expect(screen.queryByText("Not connected.")).toBeNull();
    expect(screen.queryByRole("link", { name: "Connect" })).toBeNull();
  });
});

describe("NotificationsTab alert window", () => {
  it("describes email notifications as windowed digests", () => {
    renderTab();
    expect(
      screen.getByText(
        "New and reopened signals from detectors and loops are batched into one email per alert window.",
      ),
    ).toBeTruthy();
  });

  it("shows the Webhook section on the Notifications tab", async () => {
    renderTab();
    expect(await screen.findByRole("heading", { name: "Webhook" })).toBeTruthy();
  });

  it("saves against the displayed recipient list and surfaces a stale edit", async () => {
    const creator = "creator@example.com";
    mocks.project.alert_emails = [creator];
    mocks.updateProject.mockRejectedValueOnce(new ApiError(409, "Email recipients changed."));
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: "Remove recipient" }));
    fireEvent.click(screen.getAllByRole("button", { name: /^Save$/ })[0]);
    expect((await screen.findByRole("alert")).textContent).toBe("Email recipients changed.");
    expect(mocks.updateProject).toHaveBeenCalledWith("w1", "p1", {
      alert_emails: [],
      expected_alert_emails: [creator],
    });
  });

  it("hydrates the saved window from the project", () => {
    mocks.project.alert_window = "1h";
    renderTab();
    const trigger = screen.getByRole("combobox", { name: /window/i }) as HTMLSelectElement;
    expect(trigger.value).toBe("1h");
  });

  it("saves a changed window via alert_window", async () => {
    mocks.project.alert_window = "10m";
    renderTab();
    const trigger = screen.getByRole("combobox", { name: /window/i });
    fireEvent.change(trigger, { target: { value: "2h" } });
    fireEvent.click(screen.getByRole("button", { name: /save alert window/i }));
    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith("w1", "p1", { alert_window: "2h" }),
    );
  });

  it("disables Save window until the selection changes", () => {
    mocks.project.alert_window = "10m";
    renderTab();
    const save = screen.getByRole("button", { name: /save alert window/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByRole("combobox", { name: /window/i }), {
      target: { value: "5m" },
    });
    expect(save.disabled).toBe(false);
  });
});
