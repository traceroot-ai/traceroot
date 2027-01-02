// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const session = vi.hoisted(() => ({
  current: { data: { session: { userId: "u1" } }, isPending: false } as {
    data: { session: { userId: string } } | null;
    isPending: boolean;
  },
}));
vi.mock("@/lib/auth-client", () => ({ authClient: { useSession: () => session.current } }));

import { ConnectedAssistants } from "../ConnectedAssistants";

const connection = {
  id: "consent-1",
  clientName: "Claude",
  verifiedHost: "claude.ai",
  projectId: "p1",
  projectName: "Checkout agent",
  scopes: ["mcp:read", "offline_access"],
  canWrite: false,
  createdAt: "2026-11-01T00:00:00.000Z",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function renderComponent() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ConnectedAssistants />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  session.current = { data: { session: { userId: "u1" } }, isPending: false };
});

describe("ConnectedAssistants", () => {
  it("waits for the signed-in user before loading, so the list is cached per user", () => {
    session.current = { data: null, isPending: true };
    const fetchMock = vi.fn(async () => json({ connections: [] }));
    vi.stubGlobal("fetch", fetchMock);
    renderComponent();
    expect(screen.getByText("Loading connections...")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says so when no assistant is connected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ connections: [] })),
    );
    renderComponent();
    expect(await screen.findByText("No assistants are connected.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Set up the MCP server" }).getAttribute("href")).toBe(
      "https://traceroot.ai/docs/mcp/get-started",
    );
    expect(screen.getByText(/to connect it to a project\./)).toBeTruthy();
  });

  it("lists each assistant with the project it is limited to and what it can do there", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ connections: [connection] })),
    );
    renderComponent();
    expect(await screen.findByText("Claude")).toBeTruthy();
    const row = screen.getByText("Claude").closest("tr");
    expect(
      Array.from(row?.querySelectorAll("td") ?? [])
        .slice(0, 4)
        .map((cell) => cell.textContent),
    ).toEqual(["Claude", "Checkout agent", "Read-only", "claude.ai"]);
    expect(screen.getByText("Assistants with access to one of your projects.")).toBeTruthy();
    expect(screen.queryByText(/read-only access/)).toBeNull();
  });

  it("says when an assistant can make changes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          connections: [
            { ...connection, scopes: ["mcp:read", "mcp:write", "offline_access"], canWrite: true },
          ],
        }),
      ),
    );
    renderComponent();
    const row = (await screen.findByText("Claude")).closest("tr");
    expect(row?.querySelectorAll("td")[2].textContent).toBe("Can make changes");
  });

  it("says when an assistant registered itself", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({ connections: [{ ...connection, clientName: "Acme Helper", verifiedHost: null }] }),
      ),
    );
    renderComponent();
    expect(await screen.findByText("Self-registered")).toBeTruthy();
    expect(screen.queryByText("claude.ai")).toBeNull();
  });

  it("asks before disconnecting, naming what the assistant loses, and can be cancelled", async () => {
    const fetchMock = vi.fn(async () => json({ connections: [connection] }));
    vi.stubGlobal("fetch", fetchMock);
    renderComponent();

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Disconnect Claude" })).toBeTruthy();
    expect(dialog.textContent).toContain("loses access to Checkout agent");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("disconnects an assistant and refreshes the list", async () => {
    let connected = true;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        connected = false;
        return json({ ok: true });
      }
      return json({ connections: connected ? [connection] : [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderComponent();

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Disconnect" }),
    );

    await waitFor(() => expect(screen.getByText("No assistants are connected.")).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/oauth/connections/consent-1",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("shows why a disconnect failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "DELETE" ? json({}, 500) : json({ connections: [connection] }),
      ),
    );
    renderComponent();

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Disconnect" }),
    );

    expect((await screen.findByRole("alert")).textContent).toContain("Could not disconnect");
  });
});
