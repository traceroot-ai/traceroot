// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, fireEvent, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  signUpEmail: vi.fn(),
  signInSocial: vi.fn(),
  loadClient: vi.fn(),
}));

let searchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }),
  useSearchParams: () => searchParams,
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    signUp: { email: (...args: unknown[]) => mocks.signUpEmail(...args) },
    signIn: { social: (...args: unknown[]) => mocks.signInSocial(...args) },
  },
}));

vi.mock("@/env", () => ({ env: {} }));

// The page reads the assistant being connected from the database.
vi.mock("@/lib/oauth/load-client-display", () => ({
  loadConnectionForCallback: (...args: unknown[]) => mocks.loadClient(...args),
}));

import { env } from "@/env";
import SignUpPage from "../page";

function setParams(params: Record<string, string>) {
  searchParams = new URLSearchParams(params);
}

// The page is a server component: resolve it with the current query, then render.
async function renderPage() {
  const params = Object.fromEntries(searchParams.entries());
  render(await SignUpPage({ searchParams: Promise.resolve(params) }));
}

function fillForm(email = "kai@acme.io") {
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Kai" } });
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: email } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });
}

beforeEach(() => {
  mocks.loadClient.mockResolvedValue(null);
  env.TRACEROOT_CLOUD_ENV = undefined;
  env.AUTH_GITHUB_CLIENT_ID = "";
  env.AUTH_GITHUB_CLIENT_SECRET = "";
  env.AUTH_GOOGLE_CLIENT_ID = "";
  env.AUTH_GOOGLE_CLIENT_SECRET = "";
  env.AUTH_AGENTID_CLIENT_ID = "";
  env.AUTH_AGENTID_CLIENT_SECRET = "";
});

afterEach(() => {
  cleanup();
  mocks.push.mockReset();
  mocks.refresh.mockReset();
  mocks.signUpEmail.mockReset();
  mocks.signInSocial.mockReset();
  searchParams = new URLSearchParams();
});

describe("SignUpPage", () => {
  it("shows a validation error and does not submit a signup without a name", async () => {
    await renderPage();
    fillForm();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

    expect(await screen.findByText("Name is required")).toBeTruthy();
    expect(mocks.signUpEmail).not.toHaveBeenCalled();
  });

  it("asks for the password once and sends it with the name and email", async () => {
    mocks.signUpEmail.mockResolvedValue({ data: { token: "session-token" }, error: null });

    await renderPage();
    expect(document.querySelectorAll('input[type="password"]')).toHaveLength(1);
    fillForm("kai@workspace.test");
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

    await waitFor(() => expect(mocks.signUpEmail).toHaveBeenCalled());
    expect(mocks.signUpEmail).toHaveBeenCalledWith({
      name: "Kai",
      email: "kai@workspace.test",
      password: "password123",
      callbackURL: "/onboarding",
    });
  });

  it("rejects a password shorter than 8 characters", async () => {
    await renderPage();
    fillForm("kai@workspace.test");
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "short" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

    expect(await screen.findByText("Password must be at least 8 characters")).toBeTruthy();
    expect(mocks.signUpEmail).not.toHaveBeenCalled();
  });

  it("shows GitHub disabled, and AgentID disabled until its client is configured", async () => {
    await renderPage();
    expect(
      (screen.getByRole("button", { name: "Continue with GitHub" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Continue with AgentID" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText(/Signing up an AI agent\?/)).toBeTruthy();
    // Google keeps its existing rule: shown only when its client is configured.
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
  });

  it("orders GitHub, then Google, then the form, then AgentID, as in the design", async () => {
    env.AUTH_GOOGLE_CLIENT_ID = "test-client";
    env.AUTH_GOOGLE_CLIENT_SECRET = "test-secret";
    await renderPage();
    const google = screen.getByRole("button", {
      name: "Continue with Google",
    }) as HTMLButtonElement;
    expect(google.disabled).toBe(false);
    const order = [
      screen.getByRole("button", { name: "Continue with GitHub" }),
      google,
      screen.getByRole("button", { name: "Sign up" }),
      screen.getByRole("button", { name: "Continue with AgentID" }),
    ];
    for (let i = 1; i < order.length; i++) {
      expect(
        order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("submits a test-domain signup and onboards outside traceroot Cloud", async () => {
    mocks.signUpEmail.mockResolvedValue({ data: { token: "session-token" }, error: null });

    await renderPage();
    fillForm("kai@workspace.test");
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/onboarding"));
    expect(mocks.signUpEmail).toHaveBeenCalledWith(
      expect.objectContaining({ email: "kai@workspace.test" }),
    );
  });

  it.each([
    ["/device?user_code=ABCD1234", "/onboarding?callbackUrl=%2Fdevice%3Fuser_code%3DABCD1234"],
    ["/redeem?code=ignored", "/onboarding?callbackUrl=%2Fredeem"],
    [
      "/oauth/continue?client_id=app",
      "/onboarding?callbackUrl=%2Foauth%2Fcontinue%3Fclient_id%3Dapp",
    ],
    [
      "/invites/47a1bb0f-50a7-4890-b280-e96ec54f2812",
      "/invites/47a1bb0f-50a7-4890-b280-e96ec54f2812",
    ],
    ["https://example.com/untrusted", "/onboarding"],
  ])(
    "keeps the safe destination for verification and resend from %s",
    async (callbackUrl, destination) => {
      setParams({ callbackUrl });
      mocks.signUpEmail.mockResolvedValue({ data: { token: null }, error: null });
      await renderPage();
      fillForm();
      fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

      expect(await screen.findByText("Check your inbox")).toBeTruthy();
      expect(screen.getByText("kai@acme.io")).toBeTruthy();
      expect(mocks.signUpEmail).toHaveBeenCalledWith(
        expect.objectContaining({ callbackURL: destination }),
      );
      expect(screen.getByRole("link", { name: /sign in/i }).getAttribute("href")).toBe(
        `/auth/sign-in?callbackUrl=${encodeURIComponent(destination)}`,
      );
      expect(mocks.push).not.toHaveBeenCalled();
    },
  );

  it.each(["/redeem", "/onboarding?callbackUrl=%2Fredeem", "/redeem?code=ignored"])(
    "returns to bare redemption from %s",
    async (callbackUrl) => {
      setParams({ callbackUrl });
      mocks.signUpEmail.mockResolvedValue({ data: { token: "session-token" }, error: null });
      await renderPage();
      if (callbackUrl.startsWith("/redeem")) {
        expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe(
          "/auth/sign-in?callbackUrl=%2Fredeem",
        );
      }
      fillForm();
      fireEvent.click(screen.getByRole("button", { name: "Sign up" }));
      await waitFor(() =>
        expect(mocks.push).toHaveBeenCalledWith("/onboarding?callbackUrl=%2Fredeem"),
      );
    },
  );

  it("routes a device-login signup through onboarding, carrying the device URL back", async () => {
    // Onboarding has to run before the device code is approved. Approving first
    // releases the waiting CLI, which immediately asks the account for a project
    // — and a brand-new account has no workspace to hold one until this form is
    // submitted.
    setParams({ callbackUrl: "/device?user_code=ABCD1234" });
    mocks.signUpEmail.mockResolvedValue({ data: { token: "session-token" }, error: null });

    await renderPage();
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

    await waitFor(() => expect(mocks.push).toHaveBeenCalled());
    const dest = mocks.push.mock.calls[0][0] as string;
    expect(dest.startsWith("/onboarding?")).toBe(true);
    expect(dest).toContain(`callbackUrl=${encodeURIComponent("/device?user_code=ABCD1234")}`);
  });

  it("keeps the terminal's hand-back when it comes back through onboarding", async () => {
    // "Not you? Sign out" on a sign-up step sends sign-in back to /onboarding,
    // carrying the device URL; signing up a new account from there must too.
    setParams({
      callbackUrl: `/onboarding?callbackUrl=${encodeURIComponent("/device?user_code=ABCD1234")}`,
    });
    mocks.signUpEmail.mockResolvedValue({ data: { token: "session-token" }, error: null });
    await renderPage();
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

    await waitFor(() => expect(mocks.push).toHaveBeenCalled());
    const dest = new URL(mocks.push.mock.calls[0][0], "http://x");
    expect(dest.pathname).toBe("/onboarding");
    expect(dest.searchParams.get("callbackUrl")).toBe("/device?user_code=ABCD1234");
  });

  it("carries only a device hand-back through onboarding", async () => {
    setParams({
      callbackUrl: `/onboarding?callbackUrl=${encodeURIComponent("/projects/p1/traces")}`,
    });
    mocks.signUpEmail.mockResolvedValue({ data: { token: "session-token" }, error: null });
    await renderPage();
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/onboarding"));
  });

  it("passes the same onboarding destination to Google sign-up", async () => {
    // `signIn.social` is better-auth's only social entry point, so this button
    // signs an existing account in as readily as it creates one — and with
    // Google a trusted linking provider, it also answers for an existing email
    // account at the same address. Both land on onboarding without being new,
    // which is why onboarding checks the account rather than trusting the route:
    // see "hands an account that already owns a workspace straight back" in
    // app/onboarding/page.test.tsx. Splitting the destination here instead (with
    // better-auth's `newUserCallbackURL`) would put the rule back in the one
    // place that cannot see a workspace.
    setParams({ callbackUrl: "/device?user_code=ABCD1234" });
    mocks.signInSocial.mockResolvedValue(undefined);

    env.AUTH_GOOGLE_CLIENT_ID = "test-client";
    env.AUTH_GOOGLE_CLIENT_SECRET = "test-secret";
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));

    await waitFor(() => expect(mocks.signInSocial).toHaveBeenCalled());
    const arg = mocks.signInSocial.mock.calls[0][0] as { provider: string; callbackURL: string };
    expect(arg.provider).toBe("google");
    expect(arg.callbackURL.startsWith("/onboarding?")).toBe(true);
    expect(arg.callbackURL).toContain(
      `callbackUrl=${encodeURIComponent("/device?user_code=ABCD1234")}`,
    );
  });

  const invitePath = "/invites/17bda1ba-0326-4227-8d21-f9d20368b55c";

  it("returns an invited email signup to its workspace invitation", async () => {
    setParams({ callbackUrl: invitePath });
    mocks.signUpEmail.mockResolvedValue({ data: { token: "session-token" }, error: null });
    await renderPage();
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith(invitePath));
  });

  it("returns invited social signups to the same invitation", async () => {
    env.AUTH_GOOGLE_CLIENT_ID = "test-client";
    env.AUTH_GOOGLE_CLIENT_SECRET = "test-secret";
    setParams({ callbackUrl: invitePath });
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() =>
      expect(mocks.signInSocial).toHaveBeenCalledWith(
        expect.objectContaining({ callbackURL: invitePath }),
      ),
    );
  });

  it.each([
    "/projects/p1/traces",
    `${invitePath}/other`,
    "/invites/not-an-id",
    `https://elsewhere.test${invitePath}`,
  ])("onboards directly for an unrelated callback %s", async (callbackUrl) => {
    setParams({ callbackUrl });
    mocks.signUpEmail.mockResolvedValue({ data: { token: "session-token" }, error: null });
    await renderPage();
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/onboarding"));
  });

  it("does not funnel a lookalike /device-prefixed path into the device flow", async () => {
    // Exact-path match: only /device (the consent page) is the device flow, not
    // a future route like /device-settings.
    setParams({ callbackUrl: "/device-settings" });
    mocks.signUpEmail.mockResolvedValue({ data: { token: "session-token" }, error: null });

    await renderPage();
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/onboarding"));
  });

  it("carries the callback to the sign-in link", async () => {
    setParams({ callbackUrl: "/device?user_code=ABCD1234" });

    await renderPage();
    const link = screen.getByRole("link", { name: "Sign in" });
    expect(link.getAttribute("href")).toBe(
      `/auth/sign-in?callbackUrl=${encodeURIComponent("/device?user_code=ABCD1234")}`,
    );
  });

  it.each([
    ["production", "kai@example.com", "This email domain can't receive mail"],
    ["staging", "kai@mailinator.com", "Disposable email addresses aren't supported"],
  ] as const)("shows the %s rejection for %s inline", async (cloudEnv, email, message) => {
    env.TRACEROOT_CLOUD_ENV = cloudEnv;
    await renderPage();
    fillForm(email);
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

    expect(await screen.findByText(new RegExp(message))).toBeTruthy();
    expect(mocks.signUpEmail).not.toHaveBeenCalled();
  });

  it("uses a bare sign-in link when there is no callback", async () => {
    await renderPage();
    const link = screen.getByRole("link", { name: "Sign in" });
    expect(link.getAttribute("href")).toBe("/auth/sign-in");
  });

  it("names the assistant and returns to its authorization after onboarding", async () => {
    const callback = "/oauth/continue?response_type=code&client_id=https%3A%2F%2Fclaude.ai%2Fdoc";
    setParams({ callbackUrl: callback });
    mocks.loadClient.mockResolvedValue({
      name: "Claude",
      verifiedHost: "claude.ai",
      localOnly: false,
    });
    mocks.signUpEmail.mockResolvedValue({ data: { token: "session-token" }, error: null });

    await renderPage();
    expect(mocks.loadClient).toHaveBeenCalledWith({ callbackUrl: callback });
    expect(
      screen.getByRole("heading", { name: "Create an account to connect Claude" }),
    ).toBeTruthy();
    expect(screen.getByText("Then set up a project for Claude to read.")).toBeTruthy();
    expect(screen.getByText("claude.ai")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));

    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith(
        `/onboarding?callbackUrl=${encodeURIComponent(callback)}`,
      ),
    );
  });

  it("warns that a self-registered assistant is unverified", async () => {
    setParams({ callbackUrl: "/oauth/continue?client_id=dcr-1" });
    mocks.loadClient.mockResolvedValue({
      name: "Acme Helper",
      verifiedHost: null,
      localOnly: false,
    });

    await renderPage();
    expect(
      screen.getByRole("heading", { name: "Create an account to connect Acme Helper" }),
    ).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Unverified application");
  });

  it("shows progress and blocks a second submit while creating the account", async () => {
    mocks.signUpEmail.mockReturnValue(new Promise(() => {}));
    await renderPage();
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign up" }));
    const button = await screen.findByRole("button", { name: "Creating account..." });
    expect(button.hasAttribute("disabled")).toBe(true);
  });
});

describe("SignUpPage social buttons", () => {
  it("sends an AgentID sign-up to the same onboarding destination as Google", async () => {
    setParams({ callbackUrl: "/device?user_code=ABCD1234" });
    mocks.signInSocial.mockReturnValue(new Promise(() => {}));

    env.AUTH_GOOGLE_CLIENT_ID = "test-client";
    env.AUTH_GOOGLE_CLIENT_SECRET = "test-secret";
    env.AUTH_AGENTID_CLIENT_ID = "agentid-client";
    env.AUTH_AGENTID_CLIENT_SECRET = "agentid-secret";
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Continue with AgentID" }));

    const arg = mocks.signInSocial.mock.calls[0][0] as { provider: string; callbackURL: string };
    expect(arg.provider).toBe("agentid");
    expect(arg.callbackURL).toBe(
      `/onboarding?callbackUrl=${encodeURIComponent("/device?user_code=ABCD1234")}`,
    );
    expect(
      (screen.getByRole("button", { name: "Continue with Google" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

it.each(["google", "github"] as const)(
  "keeps the canonical redemption callback through %s",
  async (provider) => {
    setParams({
      callbackUrl: "/redeem?code=ignored",
      utm_source: "partner",
      utm_campaign: "seasonal",
    });
    mocks.signInSocial.mockResolvedValue({ error: null });
    env.AUTH_GITHUB_CLIENT_ID = "configured";
    env.AUTH_GITHUB_CLIENT_SECRET = "configured";
    env.AUTH_GOOGLE_CLIENT_ID = "configured";
    env.AUTH_GOOGLE_CLIENT_SECRET = "configured";
    await renderPage();
    fireEvent.click(
      screen.getByRole("button", {
        name: provider === "google" ? "Continue with Google" : "Continue with GitHub",
      }),
    );
    await waitFor(() =>
      expect(mocks.signInSocial).toHaveBeenCalledWith({
        provider,
        callbackURL: "/onboarding?callbackUrl=%2Fredeem",
      }),
    );
  },
);

it("waits for Turnstile, retries a failed load and never reuses a submitted token", async () => {
  Object.assign(env, {
    TRACEROOT_CLOUD_ENV: "staging",
    SIGNUP_GUARD_REDIS_URL: "redis://localhost",
    TURNSTILE_SITE_KEY: "site",
    TURNSTILE_SECRET_KEY: "secret",
  });
  const widget = vi.fn().mockReturnValue("one");
  window.turnstile = { render: widget, remove: vi.fn() };
  try {
    mocks.signUpEmail.mockResolvedValue({ error: { message: "Please retry" } });
    await renderPage();
    fillForm();
    const submit = screen.getByRole("button", { name: "Sign up" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await waitFor(() => expect(widget).toHaveBeenCalled());
    const opts = widget.mock.calls[0][1];
    expect(opts).toMatchObject({ action: "verify_email", sitekey: "site" });
    opts["error-callback"]();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(widget).toHaveBeenCalledTimes(2));
    widget.mock.calls[1][1].callback("one-use");
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() =>
      expect(mocks.signUpEmail).toHaveBeenCalledWith(
        expect.objectContaining({ fetchOptions: { headers: { "x-captcha-response": "one-use" } } }),
      ),
    );
    await waitFor(() => expect(widget).toHaveBeenCalledTimes(3));
    expect(submit.disabled).toBe(true);
  } finally {
    delete window.turnstile;
    delete env.SIGNUP_GUARD_REDIS_URL;
    delete env.TURNSTILE_SITE_KEY;
    delete env.TURNSTILE_SECRET_KEY;
  }
});
