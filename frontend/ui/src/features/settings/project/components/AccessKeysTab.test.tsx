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
  expect(
    dialog.getByText("Send telemetry, write labels, datasets and evaluation runs, and read"),
  ).toBeTruthy();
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

const keyRow = (id: string, scope: "read" | "ingest" | "admin", keyHint: string) => ({
  id,
  name: id,
  scope,
  key_hint: keyHint,
  create_time: "2026-01-01T00:00:00Z",
  last_use_time: null,
  expire_time: null,
});

function envBlock() {
  return screen.getByText(/^TRACEROOT_API_KEY=/).textContent;
}

async function createKey(scope: "read" | "ingest") {
  fireEvent.click(screen.getByRole("button", { name: "Create new API key" }));
  const dialog = within(screen.getByRole("dialog"));
  if (scope === "read") fireEvent.click(dialog.getByRole("radio", { name: /^Read only/ }));
  fireEvent.click(dialog.getByRole("button", { name: "Create" }));
}

function renderWithoutRetries() {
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

it("puts the newest key that can send telemetry in .env, never a read-only one", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({
    access_keys: [
      keyRow("newest-read", "read", "tr-rrrr0000rrrr"),
      keyRow("older-ingest", "ingest", "tr-iiii1111iiii"),
    ],
  });
  renderTab();
  await screen.findByText("newest-read");
  expect(envBlock()).toBe('TRACEROOT_API_KEY="tr-iiii...iiii"');
});

it("falls back to the placeholder when every key is read-only", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({
    access_keys: [keyRow("only-read", "read", "tr-rrrr0000rrrr")],
  });
  renderTab();
  await screen.findByText("only-read");
  expect(envBlock()).toBe('TRACEROOT_API_KEY="tr-..."');
});

it("shows a fresh read-only key outside the .env block, labelled read-only", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({
    access_keys: [keyRow("older-ingest", "ingest", "tr-iiii1111iiii")],
  });
  vi.mocked(createAccessKey).mockResolvedValue({
    data: { ...keyRow("fresh", "read", "tr-fres"), key: "tr-fresh-read-secret" },
  });
  renderWithoutRetries();
  await screen.findByText("older-ingest");
  await createKey("read");

  expect(await screen.findByText("tr-fresh-read-secret")).toBeTruthy();
  expect(
    screen.getByText("Read-only key: use it for reading project data; it can't send telemetry."),
  ).toBeTruthy();
  expect(envBlock()).toBe('TRACEROOT_API_KEY="tr-iiii...iiii"');
});

it("puts a fresh ingest key in .env without the read-only note", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({ access_keys: [] });
  vi.mocked(createAccessKey).mockResolvedValue({
    data: { ...keyRow("fresh", "ingest", "tr-fres"), key: "tr-fresh-ingest-secret" },
  });
  renderWithoutRetries();
  await screen.findByText(/No API keys yet/);
  await createKey("ingest");

  expect(await screen.findByText("tr-fresh-ingest-secret")).toBeTruthy();
  expect(envBlock()).toBe('TRACEROOT_API_KEY="tr-fresh-ingest-secret"');
  expect(screen.queryByText(/Read-only key:/)).toBeNull();
});

it.each([
  ["reports ingest", "ingest"],
  ["reports no scope", undefined],
])(
  "revokes and hides the key when a read-only request comes back wider (server %s)",
  async (_label, returnedScope) => {
    vi.mocked(getAccessKeys).mockResolvedValue({ access_keys: [] });
    vi.mocked(createAccessKey).mockResolvedValue({
      data: {
        ...keyRow("wider", "ingest", "tr-wide"),
        scope: returnedScope as "ingest",
        key: "tr-wider-secret",
      },
    });
    vi.mocked(deleteAccessKey).mockResolvedValue(undefined);
    renderWithoutRetries();
    await screen.findByText(/No API keys yet/);
    await createKey("read");

    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert.textContent).toBe(
      "The server could not create a read-only key; nothing was created. Try again after the update finishes.",
    );
    expect(deleteAccessKey).toHaveBeenCalledWith("p", "wider");
    expect(screen.queryByText(/tr-wider-secret/)).toBeNull();
    expect(screen.queryByText(/New API key created/)).toBeNull();
  },
);

it("says so when the wider key could not be revoked, still without showing it", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({ access_keys: [] });
  vi.mocked(createAccessKey).mockResolvedValue({
    data: { ...keyRow("wider", "ingest", "tr-wide"), key: "tr-wider-secret" },
  });
  vi.mocked(deleteAccessKey).mockRejectedValue(new Error("network"));
  renderWithoutRetries();
  await screen.findByText(/No API keys yet/);
  await createKey("read");

  const alert = await within(screen.getByRole("dialog")).findByRole("alert");
  expect(alert.textContent).toMatch(/could not be removed\. Delete it from the list below/);
  expect(screen.queryByText(/tr-wider-secret/)).toBeNull();
});

it("accepts an ingest key from a server that reports no scope", async () => {
  vi.mocked(getAccessKeys).mockResolvedValue({ access_keys: [] });
  vi.mocked(createAccessKey).mockResolvedValue({
    data: {
      ...keyRow("old", "ingest", "tr-old"),
      scope: undefined as unknown as "ingest",
      key: "tr-old-server-secret",
    },
  });
  renderWithoutRetries();
  await screen.findByText(/No API keys yet/);
  await createKey("ingest");

  expect(await screen.findByText("tr-old-server-secret")).toBeTruthy();
  expect(deleteAccessKey).not.toHaveBeenCalled();
  expect(envBlock()).toBe('TRACEROOT_API_KEY="tr-old-server-secret"');
});
