// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({
  getSignalWebhook: vi.fn(),
  saveSignalWebhook: vi.fn(),
  deleteSignalWebhook: vi.fn(),
  testSignalWebhook: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
  ...api,
  ApiError: class ApiError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
    }
  },
}));

import { ApiError } from "@/lib/api";
import { ImpersonationError } from "@/lib/api/errors";
import { SignalWebhookSection, describeTestResult } from "./SignalWebhookSection";

let client: QueryClient;
const renderIt = () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SignalWebhookSection workspaceId="w1" projectId="p1" />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  api.getSignalWebhook.mockResolvedValue({ enabled: false, url: null, secret_last4: null });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("SignalWebhookSection", () => {
  it("saves the url and shows the secret once, then only its last four characters", async () => {
    api.saveSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
      secret: "trwhsec_FULLSECRET",
    });
    renderIt();
    const input = await screen.findByLabelText("Webhook URL");
    fireEvent.change(input, { target: { value: "https://hooks.example.com/in" } });
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(screen.getByLabelText("Save webhook"));

    expect((await screen.findAllByText("trwhsec_FULLSECRET")).length).toBeGreaterThan(0);
    expect(api.saveSignalWebhook).toHaveBeenCalledWith("w1", "p1", {
      enabled: true,
      url: "https://hooks.example.com/in",
    });

    fireEvent.click(screen.getByText(/I've copied the secret/));
    await waitFor(() => expect(screen.queryByText("trwhsec_FULLSECRET")).toBeNull());
    expect(screen.getByText(/trwhsec_…beef/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("FULLSECRET");
  });

  it("restores a saved config after a reload", async () => {
    api.getSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
    });
    renderIt();
    const input = (await screen.findByLabelText("Webhook URL")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("https://hooks.example.com/in"));
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  });

  it("shows the HTTP status of a test send", async () => {
    api.getSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
    });
    api.testSignalWebhook.mockResolvedValue({ ok: true, status: 204, duration_ms: 31 });
    renderIt();
    const button = await screen.findByLabelText("Send test");
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByRole("status")).textContent).toContain("HTTP 204");
  });

  it("shows the reason when a test fails", async () => {
    api.getSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
    });
    api.testSignalWebhook.mockResolvedValue({
      ok: false,
      reason: "blocked-address",
      duration_ms: 1,
    });
    renderIt();
    const button = await screen.findByLabelText("Send test");
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByRole("status")).textContent).toContain("private, loopback");
  });

  it("disables the test until the changes are saved", async () => {
    api.getSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
    });
    renderIt();
    const input = await screen.findByLabelText("Webhook URL");
    await waitFor(() => expect((input as HTMLInputElement).value).not.toBe(""));
    fireEvent.change(input, { target: { value: "https://other.example.com/in" } });
    expect((screen.getByLabelText("Send test") as HTMLButtonElement).disabled).toBe(true);
  });

  it("does not let an emptied url be saved, and says how to remove the webhook", async () => {
    api.getSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
    });
    renderIt();
    const input = await screen.findByLabelText("Webhook URL");
    await waitFor(() => expect((input as HTMLInputElement).value).not.toBe(""));
    fireEvent.change(input, { target: { value: "" } });
    expect((screen.getByLabelText("Save webhook") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/use Remove to delete the webhook/)).toBeTruthy();
    expect(api.saveSignalWebhook).not.toHaveBeenCalled();
  });

  it("keeps the secret dialog open when the user presses Escape", async () => {
    api.saveSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
      secret: "trwhsec_FULLSECRET",
    });
    renderIt();
    fireEvent.change(await screen.findByLabelText("Webhook URL"), {
      target: { value: "https://hooks.example.com/in" },
    });
    fireEvent.click(screen.getByLabelText("Save webhook"));
    await screen.findAllByText("trwhsec_FULLSECRET");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.getAllByText("trwhsec_FULLSECRET").length).toBeGreaterThan(0);
  });

  it("locks the switch and the url while a save is in flight, so edits are not lost", async () => {
    let finish: (v: unknown) => void = () => {};
    api.saveSignalWebhook.mockReturnValue(new Promise((r) => (finish = r)));
    renderIt();
    const input = (await screen.findByLabelText("Webhook URL")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "https://hooks.example.com/in" } });
    fireEvent.click(screen.getByLabelText("Save webhook"));
    await waitFor(() => expect(input.disabled).toBe(true));
    expect((screen.getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
    finish({
      enabled: false,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
      secret: "trwhsec_X",
    });
    await waitFor(() => expect(input.disabled).toBe(false));
  });

  it("keeps showing loaded settings when a background refetch fails", async () => {
    api.getSignalWebhook.mockResolvedValueOnce({
      enabled: true,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
    });
    renderIt();
    const input = (await screen.findByLabelText("Webhook URL")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("https://hooks.example.com/in"));
    api.getSignalWebhook.mockRejectedValue(new Error("network"));
    await client.refetchQueries({ queryKey: ["signal-webhook", "p1"] });
    await waitFor(() =>
      expect(client.getQueryState(["signal-webhook", "p1"])?.status).toBe("error"),
    );
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
    expect((screen.getByLabelText("Webhook URL") as HTMLInputElement).value).toBe(
      "https://hooks.example.com/in",
    );
  });

  it("stops showing the settings when a refetch says access was lost (403)", async () => {
    api.getSignalWebhook.mockResolvedValueOnce({
      enabled: true,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
    });
    renderIt();
    await screen.findByLabelText("Webhook URL");
    api.getSignalWebhook.mockRejectedValue(new ApiError(403, "Requires ADMIN role or higher"));
    await client.refetchQueries({ queryKey: ["signal-webhook", "p1"] });
    expect(await screen.findByText(/Only workspace admins/)).toBeTruthy();
    expect(screen.queryByLabelText("Webhook URL")).toBeNull();
  });

  it("has no close button on the one-time secret dialog", async () => {
    api.saveSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
      secret: "trwhsec_FULLSECRET",
    });
    renderIt();
    fireEvent.change(await screen.findByLabelText("Webhook URL"), {
      target: { value: "https://hooks.example.com/in" },
    });
    fireEvent.click(screen.getByLabelText("Save webhook"));
    await screen.findAllByText("trwhsec_FULLSECRET");
    expect(screen.queryByText("Close")).toBeNull();
    expect(screen.getByText(/I've copied the secret/)).toBeTruthy();
  });

  it("does not keep the saved url in the query cache after the block unmounts", async () => {
    api.getSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://hooks.invalid/in?token=PLACEHOLDER_TOKEN",
      secret_last4: "beef",
    });
    const view = renderIt();
    const input = (await screen.findByLabelText("Webhook URL")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toContain("PLACEHOLDER_TOKEN"));
    expect(client.getQueryData(["signal-webhook", "p1"])).toBeTruthy();
    view.unmount();
    await waitFor(() => expect(client.getQueryData(["signal-webhook", "p1"])).toBeUndefined());
  });

  it("lets an admin switch the webhook off while its host name no longer resolves", async () => {
    // The server re-resolves a URL it is sent. This mock fails that lookup, so a request
    // that carries the unchanged URL would be refused; one that carries only the switch is not.
    api.saveSignalWebhook.mockImplementation(
      async (_w: string, _p: string, data: { enabled?: boolean; url?: string }) => {
        if (data.url !== undefined) {
          throw new ApiError(400, "The URL's host name could not be resolved.");
        }
        return { enabled: data.enabled, url: "https://gone.example.com/in", secret_last4: "beef" };
      },
    );
    api.getSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://gone.example.com/in",
      secret_last4: "beef",
    });
    renderIt();
    const input = (await screen.findByLabelText("Webhook URL")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("https://gone.example.com/in"));
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(screen.getByLabelText("Save webhook"));
    await waitFor(() => expect(api.saveSignalWebhook).toHaveBeenCalledTimes(1));
    expect(api.saveSignalWebhook).toHaveBeenCalledWith("w1", "p1", { enabled: false });
    await waitFor(() =>
      expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false"),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("still sends the url when it was changed", async () => {
    api.saveSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://new.example.com/in",
      secret_last4: "beef",
    });
    api.getSignalWebhook.mockResolvedValue({
      enabled: true,
      url: "https://old.example.com/in",
      secret_last4: "beef",
    });
    renderIt();
    const input = (await screen.findByLabelText("Webhook URL")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("https://old.example.com/in"));
    fireEvent.change(input, { target: { value: "https://new.example.com/in" } });
    fireEvent.click(screen.getByLabelText("Save webhook"));
    await waitFor(() => expect(api.saveSignalWebhook).toHaveBeenCalledTimes(1));
    expect(api.saveSignalWebhook).toHaveBeenCalledWith("w1", "p1", {
      enabled: true,
      url: "https://new.example.com/in",
    });
  });

  it("reloads what is stored when a save is answered with 409 (removed meanwhile)", async () => {
    api.getSignalWebhook.mockResolvedValueOnce({
      enabled: false,
      url: "https://hooks.example.com/in",
      secret_last4: "beef",
    });
    renderIt();
    const input = (await screen.findByLabelText("Webhook URL")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("https://hooks.example.com/in"));
    // Another admin removes the webhook; this admin's save is then answered with 409.
    api.getSignalWebhook.mockResolvedValue({ enabled: false, url: null, secret_last4: null });
    api.saveSignalWebhook.mockRejectedValue(
      new ApiError(409, "This webhook was changed or removed while you were saving."),
    );
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(screen.getByLabelText("Save webhook"));
    expect((await screen.findByRole("alert")).textContent).toContain("changed or removed");
    await waitFor(() => expect(input.value).toBe(""));
    expect(api.getSignalWebhook).toHaveBeenCalledTimes(2);
  });

  it("shows a server refusal of the url", async () => {
    api.saveSignalWebhook.mockRejectedValue(
      new ApiError(400, "The URL must be a public https address without a username or password."),
    );
    renderIt();
    const input = await screen.findByLabelText("Webhook URL");
    fireEvent.change(input, { target: { value: "http://127.0.0.1" } });
    fireEvent.click(screen.getByLabelText("Save webhook"));
    expect((await screen.findByRole("alert")).textContent).toContain("public https address");
  });

  it("shows the impersonation message and no settings while impersonating", async () => {
    api.getSignalWebhook.mockRejectedValue(
      new ImpersonationError("Webhook settings cannot be viewed or changed while impersonating."),
    );
    renderIt();
    expect(await screen.findByText(/while impersonating/)).toBeTruthy();
    expect(screen.queryByLabelText("Webhook URL")).toBeNull();
  });

  it("tells non-admins they cannot manage it", async () => {
    api.getSignalWebhook.mockRejectedValue(new ApiError(403, "Requires ADMIN role or higher"));
    renderIt();
    expect(await screen.findByText(/Only workspace admins/)).toBeTruthy();
    expect(screen.queryByLabelText("Webhook URL")).toBeNull();
  });
});

describe("describeTestResult", () => {
  it("covers success, status failures and classified reasons", () => {
    expect(describeTestResult({ ok: true, status: 200, duration_ms: 5 })).toContain("HTTP 200");
    expect(
      describeTestResult({ ok: false, status: 500, reason: "http-error", duration_ms: 5 }),
    ).toContain("HTTP 500");
    expect(describeTestResult({ ok: false, reason: "timeout", duration_ms: 5000 })).toContain(
      "5 seconds",
    );
  });
});
