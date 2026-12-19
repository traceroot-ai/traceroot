// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, fireEvent, waitFor, within } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  project: {
    workspace_id: "w1",
    alert_emails: [] as string[],
    alert_window: "10m",
  } as any,
  workspace: { role: "ADMIN" },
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
import { ApiError, ImpersonationError } from "@/lib/api/errors";
import { NotificationsTab } from "./NotificationsTab";
import { SettingsAccessGate, projectSettingsAccess } from "../../demo-access";

function renderTab() {
  const qc = new QueryClient();
  const result = render(
    <QueryClientProvider client={qc}>
      <SettingsAccessGate access={projectSettingsAccess("notifications", mocks.workspace)}>
        <NotificationsTab projectId="p1" />
      </SettingsAccessGate>
    </QueryClientProvider>,
  );
  return { ...result, queryClient: qc };
}

afterEach(() => {
  cleanup();
  mocks.workspace.role = "ADMIN";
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
    const { queryClient } = renderTab();
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    fireEvent.click(screen.getByRole("button", { name: "Remove recipient" }));
    fireEvent.click(screen.getAllByRole("button", { name: /^Save$/ })[0]);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Failed to save email recipients: Email recipients changed.",
    );
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["project", "p1"] });
    expect(invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["workspace", "w1"] });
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

describe("NotificationsTab drafts", () => {
  // Like the refetch that follows a save: the next render gets a new project object.
  function saveAndRefetch(changes: (body: Record<string, unknown>) => Record<string, unknown>) {
    mocks.updateProject.mockImplementationOnce(
      async (_workspaceId: string, _projectId: string, body: Record<string, unknown>) => {
        mocks.project = { ...mocks.project, ...changes(body) };
        return {};
      },
    );
  }

  async function waitUntilSaved(save: HTMLButtonElement) {
    await waitFor(() => {
      expect(mocks.updateProject).toHaveBeenCalledTimes(1);
      expect(save.textContent).toBe("Save");
      expect(save.disabled).toBe(true);
    });
  }

  it("keeps an unsaved recipient edit when the alert window is saved", async () => {
    mocks.project.alert_emails = ["existing@example.com"];
    saveAndRefetch((body) => ({ alert_window: body.alert_window }));
    renderTab();

    const emailSection = screen.getByText("Email").parentElement!.parentElement!;
    const input = within(emailSection).getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "draft@example.com" } });
    fireEvent.change(screen.getByRole("combobox", { name: /window/i }), {
      target: { value: "2h" },
    });
    const saveWindow = screen.getByRole("button", {
      name: /save alert window/i,
    }) as HTMLButtonElement;
    fireEvent.click(saveWindow);
    await waitUntilSaved(saveWindow);

    expect(input.value).toBe("draft@example.com");
    const saveEmails = within(emailSection).getByRole("button", {
      name: /^save$/i,
    }) as HTMLButtonElement;
    expect(saveEmails.disabled).toBe(false);
  });

  it("keeps an unsaved alert window when the recipients are saved", async () => {
    mocks.project.alert_emails = ["existing@example.com"];
    saveAndRefetch((body) => ({ alert_emails: body.alert_emails }));
    renderTab();

    const windowSelect = screen.getByRole("combobox", { name: /window/i }) as HTMLSelectElement;
    fireEvent.change(windowSelect, { target: { value: "2h" } });
    const emailSection = screen.getByText("Email").parentElement!.parentElement!;
    fireEvent.change(within(emailSection).getByRole("textbox"), {
      target: { value: "new@example.com" },
    });
    const saveEmails = within(emailSection).getByRole("button", {
      name: /^save$/i,
    }) as HTMLButtonElement;
    fireEvent.click(saveEmails);
    await waitUntilSaved(saveEmails);

    expect(windowSelect.value).toBe("2h");
    const saveWindow = screen.getByRole("button", {
      name: /save alert window/i,
    }) as HTMLButtonElement;
    expect(saveWindow.disabled).toBe(false);
  });

  it("drops blank recipient rows once the recipients are saved", async () => {
    mocks.project.alert_emails = ["existing@example.com"];
    saveAndRefetch(() => ({ update_time: "2026-12-17T00:00:00Z" }));
    renderTab();

    const emailSection = screen.getByText("Email").parentElement!.parentElement!;
    fireEvent.click(within(emailSection).getByRole("button", { name: /add recipient/i }));
    expect(within(emailSection).getAllByRole("textbox")).toHaveLength(2);
    const saveEmails = within(emailSection).getByRole("button", {
      name: /^save$/i,
    }) as HTMLButtonElement;
    fireEvent.click(saveEmails);
    await waitUntilSaved(saveEmails);

    expect(within(emailSection).getAllByRole("textbox")).toHaveLength(1);
    expect(mocks.updateProject).toHaveBeenCalledWith("w1", "p1", {
      alert_emails: ["existing@example.com"],
      expected_alert_emails: ["existing@example.com"],
    });
  });

  it("shows the recipients as the server saved them", async () => {
    // The creator's automatic copy is listed first however the form ordered it.
    mocks.project.alert_emails = ["creator@example.com", "a@example.com"];
    mocks.updateProject.mockImplementationOnce(async () => {
      mocks.project = { ...mocks.project, update_time: "2026-12-17T00:00:00Z" };
      return { alert_emails: ["creator@example.com", "a@example.com"] };
    });
    renderTab();

    const emailSection = screen.getByText("Email").parentElement!.parentElement!;
    fireEvent.click(within(emailSection).getAllByRole("button", { name: /remove recipient/i })[0]);
    fireEvent.click(within(emailSection).getByRole("button", { name: /add recipient/i }));
    fireEvent.change(within(emailSection).getAllByRole("textbox")[1], {
      target: { value: "creator@example.com" },
    });
    const saveEmails = within(emailSection).getByRole("button", {
      name: /^save$/i,
    }) as HTMLButtonElement;
    fireEvent.click(saveEmails);
    await waitUntilSaved(saveEmails);

    const inputs = within(emailSection).getAllByRole("textbox") as HTMLInputElement[];
    expect(inputs.map((input) => input.value)).toEqual(["creator@example.com", "a@example.com"]);
    expect(mocks.updateProject).toHaveBeenCalledWith("w1", "p1", {
      alert_emails: ["a@example.com", "creator@example.com"],
      expected_alert_emails: ["creator@example.com", "a@example.com"],
    });
  });

  it("keeps a recipient edit typed while the save was in flight", async () => {
    mocks.project.alert_emails = ["existing@example.com"];
    let finishSave: (value: Record<string, unknown>) => void = () => {};
    mocks.updateProject.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>((resolve) => (finishSave = resolve)),
    );
    renderTab();

    const emailSection = screen.getByText("Email").parentElement!.parentElement!;
    const input = within(emailSection).getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "first@example.com" } });
    const saveEmails = within(emailSection).getByRole("button", {
      name: /^save$/i,
    }) as HTMLButtonElement;
    fireEvent.click(saveEmails);
    await waitFor(() => expect(saveEmails.textContent).toBe("Saving..."));
    fireEvent.change(input, { target: { value: "second@example.com" } });
    finishSave({ alert_emails: ["first@example.com"] });
    await waitFor(() => expect(saveEmails.textContent).toBe("Save"));

    expect(input.value).toBe("second@example.com");
    expect(saveEmails.disabled).toBe(false);
  });
});

describe("NotificationsTab alert window permissions", () => {
  it("lets members view the saved selection but disables editing", () => {
    mocks.workspace.role = "MEMBER";
    renderTab();
    const select = screen.getByRole("combobox", { name: /window/i }) as HTMLSelectElement;
    const save = screen.getByRole("button", { name: /save alert window/i });

    expect(select.value).toBe("10m");
    expect(select.matches(":disabled")).toBe(true);
    expect(save.matches(":disabled")).toBe(true);
    expect(screen.getByText("Only workspace admins can change these settings.")).toBeTruthy();
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it("lets admins change and save the selection", async () => {
    renderTab();
    const select = screen.getByRole("combobox", { name: /window/i }) as HTMLSelectElement;
    const save = screen.getByRole("button", { name: /save alert window/i });
    expect(select.matches(":disabled")).toBe(false);
    expect(save.matches(":disabled")).toBe(true);
    expect(screen.queryByText(/only workspace admins/i)).toBeNull();

    fireEvent.change(select, { target: { value: "2h" } });
    expect(save.matches(":disabled")).toBe(false);
    fireEvent.click(save);

    await waitFor(() => {
      expect(mocks.updateProject).toHaveBeenCalledWith("w1", "p1", { alert_window: "2h" });
    });
  });

  it("shows the role error, restores the saved selection, and refreshes the workspace", async () => {
    mocks.updateProject.mockRejectedValueOnce(new ApiError(403, "Requires ADMIN role or higher"));
    const { queryClient } = renderTab();
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    const select = screen.getByRole("combobox", { name: /window/i }) as HTMLSelectElement;
    const save = screen.getByRole("button", { name: /save alert window/i });

    fireEvent.change(select, { target: { value: "2h" } });
    fireEvent.click(save);

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Failed to save alert window: Requires ADMIN role or higher",
    );
    expect(mocks.updateProject).toHaveBeenCalledWith("w1", "p1", { alert_window: "2h" });
    expect(select.value).toBe("10m");
    expect(save.matches(":disabled")).toBe(true);
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["workspace", "w1"] });
  });

  it("preserves the draft when impersonation prevents saving", async () => {
    mocks.updateProject.mockRejectedValueOnce(new ImpersonationError("Read-only session"));
    const { queryClient } = renderTab();
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    const select = screen.getByRole("combobox", { name: /window/i }) as HTMLSelectElement;
    const save = screen.getByRole("button", { name: /save alert window/i });

    fireEvent.change(select, { target: { value: "2h" } });
    fireEvent.click(save);

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Failed to save alert window: Read-only session",
    );
    expect(select.value).toBe("2h");
    expect(save.matches(":disabled")).toBe(false);
    expect(invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["workspace", "w1"] });
  });

  it("keeps the draft available for retry after a server error", async () => {
    mocks.updateProject.mockRejectedValueOnce(new ApiError(500, "Internal server error"));
    const { queryClient } = renderTab();
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    const select = screen.getByRole("combobox", { name: /window/i }) as HTMLSelectElement;
    const save = screen.getByRole("button", { name: /save alert window/i });

    fireEvent.change(select, { target: { value: "2h" } });
    fireEvent.click(save);

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Failed to save alert window: Internal server error",
    );
    expect(select.value).toBe("2h");
    expect(save.matches(":disabled")).toBe(false);
    expect(invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["workspace", "w1"] });
  });
});

describe("NotificationsTab email permissions", () => {
  it("lets members view recipients but disables editing", () => {
    mocks.workspace.role = "MEMBER";
    mocks.project.alert_emails = ["existing@example.com"];
    renderTab();

    const input = screen.getByRole("textbox") as HTMLInputElement;
    const add = screen.getByRole("button", { name: /add recipient/i });
    const remove = screen.getByRole("button", { name: /remove recipient/i });
    const emailSection = screen.getByText("Email").parentElement!.parentElement!;
    const save = within(emailSection).getByRole("button", { name: /^save$/i });

    expect(input.value).toBe("existing@example.com");
    for (const control of [input, add, remove, save]) {
      expect(control.matches(":disabled")).toBe(true);
    }
    expect(screen.getByText(/only workspace admins/i)).toBeTruthy();
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it("lets admins edit email recipients", async () => {
    mocks.project.alert_emails = ["existing@example.com"];
    renderTab();

    const input = screen.getByRole("textbox") as HTMLInputElement;
    const add = screen.getByRole("button", { name: /add recipient/i });
    const remove = screen.getByRole("button", { name: /remove recipient/i });
    const emailSection = screen.getByText("Email").parentElement!.parentElement!;
    const save = within(emailSection).getByRole("button", { name: /^save$/i });

    expect(input.matches(":disabled")).toBe(false);
    expect(add.matches(":disabled")).toBe(false);
    expect(remove.matches(":disabled")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.change(input, {
      target: { value: "new@example.com" },
    });
    fireEvent.click(save);

    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => {
      expect(mocks.updateProject).toHaveBeenCalledWith("w1", "p1", {
        alert_emails: ["new@example.com"],
        expected_alert_emails: ["existing@example.com"],
      });
    });
  });

  it("shows an error and restores recipients when the server rejects permission", async () => {
    mocks.workspace.role = "ADMIN";
    mocks.project.alert_emails = ["existing@example.com"];
    mocks.updateProject.mockRejectedValueOnce(new ApiError(403, "Requires ADMIN role or higher"));
    const { queryClient } = renderTab();
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");

    const input = screen.getByRole("textbox");
    const emailSection = screen.getByText("Email").parentElement!.parentElement!;
    const save = within(emailSection).getByRole("button", { name: /^save$/i });

    expect(input.matches(":disabled")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.change(input, {
      target: { value: "updated@example.com" },
    });
    fireEvent.click(save);

    const error = await screen.findByRole("alert");

    expect(error.textContent).toContain(
      "Failed to save email recipients: Requires ADMIN role or higher",
    );
    expect(mocks.updateProject).toHaveBeenCalledWith("w1", "p1", {
      alert_emails: ["updated@example.com"],
      expected_alert_emails: ["existing@example.com"],
    });
    expect((input as HTMLInputElement).value).toBe("existing@example.com");
    expect(save.matches(":disabled")).toBe(true);
    await waitFor(() => {
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["workspace", "w1"],
      });
    });
  });

  it("preserves the draft when impersonation prevents saving", async () => {
    mocks.project.alert_emails = ["existing@example.com"];
    mocks.updateProject.mockRejectedValueOnce(
      new ImpersonationError("This impersonation session is read-only."),
    );
    const { queryClient } = renderTab();
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");

    const input = screen.getByRole("textbox") as HTMLInputElement;
    const save = within(screen.getByText("Email").parentElement!.parentElement!).getByRole(
      "button",
      { name: /^save$/i },
    );
    fireEvent.change(input, { target: { value: "updated@example.com" } });
    fireEvent.click(save);

    expect((await screen.findByRole("alert")).textContent).toContain(
      "This impersonation session is read-only.",
    );
    expect(input.value).toBe("updated@example.com");
    expect(save.matches(":disabled")).toBe(false);
    expect(invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: ["workspace", "w1"],
    });
  });

  it("keeps the email draft available for retry after a server error", async () => {
    mocks.project.alert_emails = ["existing@example.com"];
    mocks.updateProject.mockRejectedValueOnce(new ApiError(500, "Internal server error"));
    renderTab();

    const input = screen.getByRole("textbox") as HTMLInputElement;
    const save = within(screen.getByText("Email").parentElement!.parentElement!).getByRole(
      "button",
      { name: /^save$/i },
    );
    fireEvent.change(input, { target: { value: "updated@example.com" } });
    fireEvent.click(save);

    expect((await screen.findByRole("alert")).textContent).toContain("Internal server error");
    expect(input.value).toBe("updated@example.com");
    expect(save.matches(":disabled")).toBe(false);
  });
});
