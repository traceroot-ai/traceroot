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

const keyRow = (id: string, scope: "read" | "ingest" | "admin" | undefined, keyHint: string) =>
  ({
    id,
    name: id,
    scope,
    key_hint: keyHint,
    create_time: "2026-01-01T00:00:00Z",
    last_use_time: null,
    expire_time: null,
  }) as Awaited<ReturnType<typeof getAccessKeys>>["access_keys"][number];

function renderTab() {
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
}

function envBlock() {
  return screen.getByText(/^TRACEROOT_API_KEY=/).textContent;
}

function openCreateDialog() {
  fireEvent.click(screen.getByRole("button", { name: "Create new API key" }));
  return within(screen.getByRole("dialog"));
}

it("shows the restriction instead of an empty key list", async () => {
  vi.mocked(getAccessKeys).mockRejectedValue(
    new ImpersonationError("API keys cannot be viewed while impersonating."),
  );
  renderTab();
  expect((await screen.findByRole("alert")).textContent).toContain("while impersonating");
  expect(screen.queryByText(/No API keys yet/)).toBeNull();
  expect(screen.queryByText("Create new API key")).toBeNull();
});

it("keeps the ordinary empty-state copy", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({ access_keys: [] });
  renderTab();
  expect(
    await screen.findByText("No API keys yet. Create one to start using the SDK."),
  ).toBeTruthy();
});

it.each([
  ["Production", "Delete API key Production"],
  [null, "Delete API key tr-1234...9012"],
])("names the delete action for API key %s", async (name, expectedLabel) => {
  vi.mocked(getAccessKeys).mockResolvedValue({
    access_keys: [{ ...keyRow("key-1", "ingest", "tr-123456789012"), name }],
  });
  renderTab();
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
      access_keys: [{ ...keyRow("key-1", "ingest", "tr-1234"), name: "Test key" }],
    });
    const api = { create: createAccessKey, update: updateAccessKey, delete: deleteAccessKey }[
      action
    ];
    vi.mocked(api).mockRejectedValue(
      new ImpersonationError("API keys cannot be managed while impersonating."),
    );
    renderTab();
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

it.each(["update", "delete"] as const)(
  "shows a non-impersonation %s error alert",
  async (action) => {
    vi.mocked(getAccessKeys).mockResolvedValue({
      access_keys: [{ ...keyRow("key-1", "ingest", "tr-1234"), name: "Test key" }],
    });
    const api = { update: updateAccessKey, delete: deleteAccessKey }[action];
    vi.mocked(api).mockRejectedValue(new Error("Internal server error"));
    renderTab();
    await screen.findByText("Test key");
    if (action === "update") fireEvent.click(screen.getByText("Test key"));
    else fireEvent.click(within(screen.getAllByRole("row")[1]).getAllByRole("button").at(-1)!);
    const dialog = within(screen.getByRole("dialog"));
    if (action === "delete")
      fireEvent.change(dialog.getByRole("textbox"), { target: { value: "Test key" } });
    fireEvent.click(
      dialog.getByRole("button", { name: action === "update" ? "Save" : "Delete API Key" }),
    );
    expect((await dialog.findByRole("alert")).textContent).toContain("Internal server error");
  },
);

it.each([
  ["the default", null, "ingest"],
  ["Read only", /^Read only/, "read"],
] as const)("creates a key with %s scope", async (_label, choice, scope) => {
  vi.mocked(getAccessKeys).mockResolvedValue({ access_keys: [] });
  vi.mocked(createAccessKey).mockResolvedValue({
    data: { ...keyRow("key-new", scope, "tr-new"), name: "Exports", key: "tr-new-secret" },
  });
  renderTab();
  const dialog = openCreateDialog();
  const ingestRadio = dialog.getByRole("radio", { name: /^Ingest/ }) as HTMLInputElement;
  expect(ingestRadio.checked).toBe(true);
  fireEvent.change(dialog.getByLabelText("Name (optional)"), { target: { value: "Exports" } });
  if (choice) fireEvent.click(dialog.getByRole("radio", { name: choice }));
  fireEvent.click(dialog.getByRole("button", { name: "Create" }));
  expect(await screen.findByText(/New API key created/)).toBeTruthy();
  expect(createAccessKey).toHaveBeenCalledWith("p", "Exports", scope);
});

it("resets the access choice to ingest when the dialog is reopened", () => {
  renderTab();
  const dialog = openCreateDialog();
  fireEvent.click(dialog.getByRole("radio", { name: /^Read only/ }));
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  const reopened = openCreateDialog();
  expect((reopened.getByRole("radio", { name: /^Ingest/ }) as HTMLInputElement).checked).toBe(true);
});

it("labels a missing scope as unknown and skips that key in the SDK snippet", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({
    access_keys: [
      keyRow("OldServer", undefined, "tr-uuuu0000uuuu"),
      keyRow("Exports", "read", "tr-1234"),
      keyRow("Production", "ingest", "tr-iiii1111iiii"),
      keyRow("Legacy", "admin", "tr-1234"),
    ],
  });
  renderTab();
  await screen.findByText("Exports");
  expect(screen.getByRole("columnheader", { name: "Access" })).toBeTruthy();
  const rows = screen.getAllByRole("row").slice(1);
  expect(rows.map((row) => within(row).getAllByRole("cell")[2].textContent)).toEqual([
    "Unknown",
    "Read only",
    "Ingest",
    "Admin",
  ]);
  expect(envBlock()).toBe('TRACEROOT_API_KEY="tr-iiii...iiii"');
});

it("never puts a read-only key in .env, from the list or on creation", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({
    access_keys: [
      keyRow("newest-read", "read", "tr-rrrr0000rrrr"),
      keyRow("older-ingest", "ingest", "tr-iiii1111iiii"),
    ],
  });
  vi.mocked(createAccessKey).mockResolvedValue({
    data: { ...keyRow("fresh", "read", "tr-fres"), key: "tr-fresh-read-secret" },
  });
  renderTab();
  await screen.findByText("newest-read");
  expect(envBlock()).toBe('TRACEROOT_API_KEY="tr-iiii...iiii"');

  const dialog = openCreateDialog();
  fireEvent.click(dialog.getByRole("radio", { name: /^Read only/ }));
  fireEvent.click(dialog.getByRole("button", { name: "Create" }));

  expect(await screen.findByText("tr-fresh-read-secret")).toBeTruthy();
  expect(
    screen.getByText("Read-only key: use it for reading project data; it can't send telemetry."),
  ).toBeTruthy();
  expect(envBlock()).toBe('TRACEROOT_API_KEY="tr-iiii...iiii"');
});

it("falls back to the placeholder in .env when every key is read-only", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({
    access_keys: [keyRow("only-read", "read", "tr-rrrr0000rrrr")],
  });
  renderTab();
  await screen.findByText("only-read");
  expect(envBlock()).toBe('TRACEROOT_API_KEY="tr-..."');
});

it("puts a fresh ingest key in .env without the read-only note", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({ access_keys: [] });
  vi.mocked(createAccessKey).mockResolvedValue({
    data: { ...keyRow("fresh", "ingest", "tr-fres"), key: "tr-fresh-ingest-secret" },
  });
  renderTab();
  await screen.findByText(/No API keys yet/);
  const dialog = openCreateDialog();
  fireEvent.click(dialog.getByRole("button", { name: "Create" }));

  expect(await screen.findByText("tr-fresh-ingest-secret")).toBeTruthy();
  expect(envBlock()).toBe('TRACEROOT_API_KEY="tr-fresh-ingest-secret"');
  expect(screen.queryByText(/Read-only key:/)).toBeNull();
});

it.each([
  ["400", "Invalid scope"],
  ["403", "Requires MEMBER role or higher"],
  ["500", "Internal server error"],
])("surfaces %s server errors in the dialog without showing a key", async (_status, message) => {
  vi.mocked(getAccessKeys).mockResolvedValue({ access_keys: [] });
  vi.mocked(createAccessKey).mockRejectedValue(new Error(message));
  renderTab();
  await screen.findByText(/No API keys yet/);

  const dialog = openCreateDialog();
  fireEvent.click(dialog.getByRole("radio", { name: /^Read only/ }));
  fireEvent.click(dialog.getByRole("button", { name: "Create" }));

  expect((await dialog.findByRole("alert")).textContent).toBe(message);
  expect(screen.queryByText(/New API key created/)).toBeNull();
  expect(deleteAccessKey).not.toHaveBeenCalled();
});

it("ignores Enter while a key creation is already pending", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({ access_keys: [] });
  vi.mocked(createAccessKey).mockImplementation(() => new Promise(() => {}));
  renderTab();
  await screen.findByText(/No API keys yet/);

  const dialog = openCreateDialog();
  const input = dialog.getByLabelText("Name (optional)");
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByRole("button", { name: "Creating..." });
  fireEvent.keyDown(input, { key: "Enter" });

  expect(createAccessKey).toHaveBeenCalledTimes(1);
});
