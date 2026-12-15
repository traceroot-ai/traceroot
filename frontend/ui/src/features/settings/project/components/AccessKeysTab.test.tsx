// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ImpersonationError } from "@/lib/api/errors";
import { getAccessKeys, createAccessKey, updateAccessKey, deleteAccessKey } from "@/lib/api";
import { AccessKeysTab } from "./AccessKeysTab";

vi.mock("@/lib/api", () => ({
  getAccessKeys: vi.fn(),
  createAccessKey: vi.fn(),
  updateAccessKey: vi.fn(),
  deleteAccessKey: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("shows the restriction instead of an empty key list", async () => {
  vi.mocked(getAccessKeys).mockRejectedValue(
    new ImpersonationError("API keys cannot be viewed while impersonating."),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <AccessKeysTab projectId="p" />
    </QueryClientProvider>,
  );
  expect((await screen.findByRole("alert")).textContent).toContain("while impersonating");
  expect(screen.queryByText(/No API keys yet/)).toBeNull();
  expect(screen.queryByText("Create new API key")).toBeNull();
});

it("keeps the ordinary empty-state copy", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({ access_keys: [] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AccessKeysTab projectId="p" />
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText("No API keys yet. Create one to start using the SDK."),
  ).toBeTruthy();
});

it.each([
  ["Production", "Delete API key Production"],
  [null, "Delete API key tr-1234...9012"],
])("names the delete action for API key %s", async (name, expectedLabel) => {
  vi.mocked(getAccessKeys).mockResolvedValue({
    access_keys: [
      {
        id: "key-1",
        name,
        key_hint: "tr-123456789012",
        create_time: "2026-01-01T00:00:00Z",
        last_use_time: null,
      },
    ],
  } as Awaited<ReturnType<typeof getAccessKeys>>);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AccessKeysTab projectId="p" />
    </QueryClientProvider>,
  );
  const button = await screen.findByRole("button", { name: expectedLabel });
  expect(button.title).toBe(expectedLabel);
  fireEvent.click(button);
  expect(screen.getByRole("dialog", { name: "Delete API Key" })).toBeTruthy();
  expect(deleteAccessKey).not.toHaveBeenCalled();
});

it.each(["create", "update", "delete"] as const)(
  "shows a %s denial and clears it when reopening",
  async (action) => {
    vi.mocked(getAccessKeys).mockResolvedValue({
      access_keys: [
        {
          id: "key-1",
          name: "Test key",
          key_hint: "tr-1234",
          create_time: new Date().toISOString(),
          last_use_time: null,
        },
      ],
    } as Awaited<ReturnType<typeof getAccessKeys>>);
    const api = { create: createAccessKey, update: updateAccessKey, delete: deleteAccessKey }[
      action
    ];
    vi.mocked(api).mockRejectedValue(
      new ImpersonationError("API keys cannot be managed while impersonating."),
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
          })
        }
      >
        <AccessKeysTab projectId="p" />
      </QueryClientProvider>,
    );
    await screen.findByText("Test key");
    const open = () => {
      if (action === "create") fireEvent.click(screen.getByText("Create new API key"));
      else if (action === "update") fireEvent.click(screen.getByText("Test key"));
      else fireEvent.click(within(screen.getAllByRole("row")[1]).getAllByRole("button").at(-1)!);
    };
    open();
    const dialog = within(screen.getByRole("dialog"));
    if (action === "delete")
      fireEvent.change(dialog.getByRole("textbox"), { target: { value: "Test key" } });
    fireEvent.click(
      dialog.getByRole("button", {
        name: { create: "Create", update: "Save", delete: "Delete API Key" }[action],
      }),
    );
    expect(await dialog.findByRole("alert")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    open();
    expect(within(screen.getByRole("dialog")).queryByRole("alert")).toBeNull();
  },
);

it("associates the API key name field with its visible label", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AccessKeysTab projectId="p" />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Create new API key" }));
  expect(within(screen.getByRole("dialog")).getByLabelText("Name (optional)")).toBeTruthy();
});

function renderTab() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AccessKeysTab projectId="p" />
    </QueryClientProvider>,
  );
}

it("offers ingest and read-only access, with ingest chosen by default", () => {
  renderTab();
  fireEvent.click(screen.getByRole("button", { name: "Create new API key" }));
  const dialog = within(screen.getByRole("dialog"));
  const group = within(dialog.getByRole("group", { name: "Access" }));
  const ingest = group.getByRole("radio", { name: /^Ingest/ }) as HTMLInputElement;
  const read = group.getByRole("radio", { name: /^Read only/ }) as HTMLInputElement;
  expect(ingest.checked).toBe(true);
  expect(read.checked).toBe(false);
  expect(dialog.getByText("Send telemetry and read")).toBeTruthy();
  expect(
    dialog.getByText("Can read project data but not send telemetry or change anything"),
  ).toBeTruthy();
});

it.each([
  ["the default", null, "ingest"],
  ["Read only", /^Read only/, "read"],
] as const)("sends the chosen scope when creating with %s", async (_label, choice, scope) => {
  vi.mocked(createAccessKey).mockResolvedValue({
    data: {
      id: "key-new",
      key: "tr-new",
      key_hint: "tr-new",
      name: "Exports",
      scope,
      expire_time: null,
      last_use_time: null,
      create_time: "2026-12-15T00:00:00Z",
    },
  });
  renderTab();
  fireEvent.click(screen.getByRole("button", { name: "Create new API key" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("Name (optional)"), { target: { value: "Exports" } });
  if (choice) fireEvent.click(dialog.getByRole("radio", { name: choice }));
  fireEvent.click(dialog.getByRole("button", { name: "Create" }));
  expect(await screen.findByText(/New API key created/)).toBeTruthy();
  expect(createAccessKey).toHaveBeenCalledWith("p", "Exports", scope);
});

it("resets the access choice to ingest when the dialog is reopened", () => {
  renderTab();
  fireEvent.click(screen.getByRole("button", { name: "Create new API key" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("radio", { name: /^Read only/ }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Create new API key" }));
  const ingest = within(screen.getByRole("dialog")).getByRole("radio", {
    name: /^Ingest/,
  }) as HTMLInputElement;
  expect(ingest.checked).toBe(true);
});

it("shows each key's access level as a badge", async () => {
  const base = { key_hint: "tr-1234", create_time: "2026-01-01T00:00:00Z", last_use_time: null };
  vi.mocked(getAccessKeys).mockResolvedValue({
    access_keys: [
      { ...base, id: "k1", name: "Exports", scope: "read" },
      { ...base, id: "k2", name: "Production", scope: "ingest" },
      { ...base, id: "k3", name: "Legacy", scope: "admin" },
    ],
  } as Awaited<ReturnType<typeof getAccessKeys>>);
  renderTab();
  await screen.findByText("Exports");
  expect(screen.getByRole("columnheader", { name: "Access" })).toBeTruthy();
  const rows = screen.getAllByRole("row").slice(1);
  expect(rows.map((row) => within(row).getAllByRole("cell")[2].textContent)).toEqual([
    "Read only",
    "Ingest",
    "Admin",
  ]);
});
