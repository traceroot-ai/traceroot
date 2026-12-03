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
import { SignalWebhookSection, describeTestResult } from "./SignalWebhookSection";

const renderIt = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SignalWebhookSection workspaceId="w1" projectId="p1" />
    </QueryClientProvider>,
  );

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
