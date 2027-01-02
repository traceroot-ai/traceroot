// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  consent: vi.fn(),
  signOut: vi.fn(),
}));

let searchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useSearchParams: () => searchParams,
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    oauth2: { consent: (...args: unknown[]) => mocks.consent(...args) },
    signOut: (...args: unknown[]) => mocks.signOut(...args),
  },
}));

import type { ProjectSelection } from "@/lib/api/oauth";
import type { OAuthClientDisplay } from "@/lib/oauth/client-display";
import { ConsentClient } from "./consent-client";

const CLAUDE = { name: "Claude", verifiedHost: "claude.ai", localOnly: false };
const SELF_REGISTERED = { name: "Acme Helper", verifiedHost: null, localOnly: false };
const QUERY = {
  client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  redirect_uri: "https://claude.ai/api/mcp/auth_callback",
  scope: "mcp:read offline_access",
  sig: "signed",
};
const WRITE_SCOPE = "mcp:read mcp:write offline_access";

const SELECTION: ProjectSelection = {
  projectId: "p1",
  projectName: "mcp-e2e",
  workspaceName: null,
  role: "MEMBER",
};
const ACME: ProjectSelection = { ...SELECTION, workspaceName: "Acme" };

// The project re-read when Allow is clicked; defaults to the one the page shows.
function stubRecheck(selection: ProjectSelection | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ selection }))),
  );
}

function renderConsent({
  client,
  accountEmail = null,
  selection = SELECTION,
}: {
  client: OAuthClientDisplay;
  accountEmail?: string | null;
  selection?: ProjectSelection | null;
}) {
  stubRecheck(selection);
  render(<ConsentClient client={client} accountEmail={accountEmail} selection={selection} />);
}

let location: { href: string };

beforeEach(() => {
  searchParams = new URLSearchParams(QUERY);
  location = { href: "" };
  Object.defineProperty(window, "location", { value: location, configurable: true });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("ConsentClient", () => {
  it("says who vouches for a metadata-document client, with no unverified warning", async () => {
    renderConsent({ client: CLAUDE, accountEmail: "kai@example.com", selection: ACME });

    await screen.findByTestId("consent-project");
    expect(screen.getByText("claude.ai").parentElement?.textContent).toBe("Published by claude.ai");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/registered itself/)).toBeNull();
  });

  it("warns, as a banner, that a self-registered client's name is unverified", async () => {
    renderConsent({ client: SELF_REGISTERED, accountEmail: "kai@example.com", selection: ACME });

    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("Unverified application");
    expect(banner.textContent).toContain("Acme Helper");
    expect(screen.queryByText(/Published by/)).toBeNull();
  });

  it("shows the workspace next to the project only when it differs", async () => {
    renderConsent({ client: CLAUDE, selection: { ...SELECTION, workspaceName: "mcp-e2e" } });
    expect((await screen.findByTestId("consent-project")).textContent).toBe("mcp-e2e");
    cleanup();

    renderConsent({ client: CLAUDE, selection: ACME });
    expect((await screen.findByTestId("consent-project")).textContent).toBe("mcp-e2e · Acme");
  });

  it("shows who is granting access and that the access is read-only", async () => {
    renderConsent({ client: CLAUDE, accountEmail: "kai@example.com", selection: ACME });

    await screen.findByTestId("consent-project");
    expect(screen.getByText("as kai@example.com")).toBeTruthy();
    expect(screen.getByText("Access").nextElementSibling?.textContent).toContain("Read-only.");
  });

  it("lists what the assistant can read, as the MCP server's tools offer it", async () => {
    renderConsent({ client: CLAUDE });

    await screen.findByTestId("consent-project");
    expect(screen.getByText("Can read").nextElementSibling?.textContent).toBe(
      "Traces and sessions, findings, signals, detectors, alerts, dashboards, datasets, evaluations and their runs, and SQL",
    );
  });

  it("says the assistant can also send feedback when asked, and what a prefilled public issue leaves out", async () => {
    renderConsent({ client: CLAUDE });

    await screen.findByTestId("consent-project");
    expect(screen.getByText("Can also").nextElementSibling?.textContent).toBe(
      "Send feedback you ask it to send to the traceroot team, with your name, email and project, if this server has feedback set up. " +
        "If you ask, it also prefills a public GitHub issue with the feedback, without your name, email or project, for you to submit yourself.",
    );
  });

  it("names the action on the primary button and approves with it, naming the scopes", async () => {
    mocks.consent.mockResolvedValue({ data: { url: "https://claude.ai/cb?code=x" }, error: null });
    renderConsent({ client: CLAUDE });

    const allow = await screen.findByRole("button", { name: "Allow Claude to read mcp-e2e" });
    expect(screen.getByText("Returns to").nextElementSibling?.textContent).toBe(
      "https://claude.ai",
    );
    // Not asked for, so not offered.
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(allow);

    await waitFor(() => expect(location.href).toBe("https://claude.ai/cb?code=x"));
    expect(mocks.consent).toHaveBeenCalledWith({ accept: true, scope: "mcp:read offline_access" });
    expect(screen.getByRole("status").textContent).toContain(
      "Taking you back to https://claude.ai",
    );
  });

  it("does not grant a project another tab chose after this page loaded", async () => {
    renderConsent({ client: CLAUDE });
    stubRecheck({ ...SELECTION, projectId: "p2", projectName: "other" });

    fireEvent.click(await screen.findByRole("button", { name: "Allow Claude to read mcp-e2e" }));

    expect(await screen.findByText(/changed in another tab/)).toBeTruthy();
    expect(mocks.consent).not.toHaveBeenCalled();
    expect(location.href).toBe("");
  });

  it("warns about a metadata document published by a host it does not recognize", async () => {
    renderConsent({
      client: { name: "Gemini", verifiedHost: "storage.googleapis.com", localOnly: false },
      accountEmail: "kai@example.com",
    });

    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("Unrecognized application");
    expect(banner.textContent).toContain("published by storage.googleapis.com");
    expect(
      screen.getByText("storage.googleapis.com", { selector: "span" }).parentElement?.textContent,
    ).toBe("Published by storage.googleapis.com");
  });

  it("refuses with Cancel", async () => {
    mocks.consent.mockResolvedValue({ data: { url: "https://claude.ai/cb?error=x" }, error: null });
    renderConsent({ client: CLAUDE });

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(mocks.consent).toHaveBeenCalledWith({ accept: false }));
  });

  it("signs out and restarts the same authorization to switch account", async () => {
    mocks.signOut.mockResolvedValue({});
    renderConsent({ client: CLAUDE, accountEmail: "kai@example.com" });

    fireEvent.click(await screen.findByRole("button", { name: "Not you? Sign out" }));

    await waitFor(() => expect(location.href).toMatch(/^\/oauth\/continue\?/));
    expect(mocks.signOut).toHaveBeenCalled();
    const restarted = new URLSearchParams(location.href.split("?")[1]);
    expect(restarted.get("client_id")).toBe(QUERY.client_id);
    expect(restarted.get("sig")).toBe("signed");
  });

  it("sends the user back to the assistant when no project is chosen", () => {
    renderConsent({ client: CLAUDE, selection: null });
    expect(screen.getByText(/No project is chosen for this connection/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Allow/ })).toBeNull();
  });

  describe("when the assistant asks to make changes", () => {
    beforeEach(() => {
      searchParams = new URLSearchParams({ ...QUERY, scope: WRITE_SCOPE });
      mocks.consent.mockResolvedValue({
        data: { url: "https://claude.ai/cb?code=x" },
        error: null,
      });
    });

    it("offers the toggle, off, and connects read-only unless it is turned on", async () => {
      renderConsent({ client: CLAUDE });

      const toggle = await screen.findByRole("switch", { name: "Allow changes in mcp-e2e" });
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(screen.getByText("Access").nextElementSibling?.textContent).toContain("Read-only.");
      expect(screen.queryByText("Can change")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Allow Claude to read mcp-e2e" }));
      await waitFor(() =>
        expect(mocks.consent).toHaveBeenCalledWith({
          accept: true,
          scope: "mcp:read offline_access",
        }),
      );
      expect((await screen.findByRole("status")).textContent).toContain(
        "Claude can now read mcp-e2e.",
      );
    });

    it("with the toggle on, says what it can and can't change, and grants changes", async () => {
      renderConsent({ client: CLAUDE });

      fireEvent.click(await screen.findByRole("switch", { name: "Allow changes in mcp-e2e" }));
      expect(screen.getByText("Can change").nextElementSibling?.textContent).toBe(
        "Create detectors, add charts to dashboards, and resolve or reopen signals",
      );
      expect(screen.getByText("Access").nextElementSibling?.textContent).toBe(
        "Can make changes. Can't delete or edit anything else, or see other projects.",
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Allow Claude to read and change mcp-e2e" }),
      );
      await waitFor(() =>
        expect(mocks.consent).toHaveBeenCalledWith({ accept: true, scope: WRITE_SCOPE }),
      );
      expect((await screen.findByRole("status")).textContent).toContain(
        "Claude can now read and make changes in mcp-e2e.",
      );
    });

    it("grants read-only again once the toggle is turned back off", async () => {
      renderConsent({ client: CLAUDE });

      const toggle = await screen.findByRole("switch", { name: "Allow changes in mcp-e2e" });
      fireEvent.click(toggle);
      fireEvent.click(toggle);
      fireEvent.click(screen.getByRole("button", { name: "Allow Claude to read mcp-e2e" }));

      await waitFor(() =>
        expect(mocks.consent).toHaveBeenCalledWith({
          accept: true,
          scope: "mcp:read offline_access",
        }),
      );
    });

    it("cannot be turned on below MEMBER, and says why", async () => {
      renderConsent({ client: CLAUDE, selection: { ...SELECTION, role: "VIEWER" } });

      const toggle = await screen.findByRole("switch", { name: "Allow changes in mcp-e2e" });
      expect((toggle as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText("Only workspace members and admins can allow changes.")).toBeTruthy();
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-checked")).toBe("false");

      fireEvent.click(screen.getByRole("button", { name: "Allow Claude to read mcp-e2e" }));
      await waitFor(() =>
        expect(mocks.consent).toHaveBeenCalledWith({
          accept: true,
          scope: "mcp:read offline_access",
        }),
      );
    });

    it.each(["mcp:write", "mcp:write offline_access"])(
      "keeps Allow off until the toggle is on when changes are all it asked for (%s)",
      async (scope) => {
        searchParams = new URLSearchParams({ ...QUERY, scope });
        renderConsent({ client: CLAUDE });

        const allow = await screen.findByRole("button", { name: "Allow Claude to read mcp-e2e" });
        expect((allow as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByText(/asked only to make changes/)).toBeTruthy();

        fireEvent.click(screen.getByRole("switch", { name: "Allow changes in mcp-e2e" }));
        fireEvent.click(
          screen.getByRole("button", { name: "Allow Claude to read and change mcp-e2e" }),
        );
        await waitFor(() => expect(mocks.consent).toHaveBeenCalledWith({ accept: true, scope }));
      },
    );

    it("refuses with Cancel, as without the toggle", async () => {
      renderConsent({ client: CLAUDE });

      fireEvent.click(await screen.findByRole("switch", { name: "Allow changes in mcp-e2e" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      await waitFor(() => expect(mocks.consent).toHaveBeenCalledWith({ accept: false }));
    });
  });

  it("tells the user they can close the tab when the assistant is a desktop app", async () => {
    searchParams = new URLSearchParams({ ...QUERY, redirect_uri: "cursor://cursor-mcp/callback" });
    mocks.consent.mockResolvedValue({ data: { url: "cursor://cursor-mcp/callback?code=x" } });
    renderConsent({ client: { name: "Cursor", verifiedHost: "cursor.com", localOnly: false } });

    fireEvent.click(await screen.findByRole("button", { name: "Allow Cursor to read mcp-e2e" }));

    expect((await screen.findByRole("status")).textContent).toContain("You can close this tab");
  });
});
