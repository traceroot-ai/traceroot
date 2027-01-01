// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  useAlertChannelOptions,
  firstAlertChannelsKey,
  type AlertChannelOptions,
} from "../hooks/use-alert-channel-options";
import { AlertsOnboarding } from "./alerts-onboarding";

vi.mock("../hooks/use-alert-channel-options", async (original) => ({
  ...(await original<typeof import("../hooks/use-alert-channel-options")>()),
  useAlertChannelOptions: vi.fn(),
}));
const options: AlertChannelOptions = {
  userId: "user",
  workspaceId: "workspace",
  defaultEmail: "ada@example.net",
  emailAvailable: true,
  slack: {
    available: false,
    entitled: true,
    connected: false,
    teamName: null,
    channelName: null,
    canManage: true,
  },
};
function show(value: AlertChannelOptions | { readOnly: true }) {
  vi.mocked(useAlertChannelOptions).mockReturnValue({ data: value } as ReturnType<
    typeof useAlertChannelOptions
  >);
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <AlertsOnboarding projectId="project" />
    </QueryClientProvider>,
  );
  return client;
}
describe("Alert notification setup", () => {
  afterEach(cleanup);

  it("shows an empty project to a viewer without presenting setup", () => {
    show({ readOnly: true });
    expect(screen.getByText("No alerts yet.")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("prefills the registered email and opens Slack setup separately so the draft stays in place", () => {
    show(options);
    expect((screen.getByLabelText("Recipient email") as HTMLInputElement).value).toBe(
      "ada@example.net",
    );
    expect((screen.getByLabelText("Email") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Slack") as HTMLInputElement).disabled).toBe(true);
    const connect = screen.getByRole("link", { name: /connect slack/i });
    expect(connect.getAttribute("target")).toBe("_blank");
    expect(connect.getAttribute("href")).toContain(
      "/api/workspaces/workspace/slack/install?returnTo=",
    );
  });

  it("carries the chosen address and project channel into the first rule", () => {
    const client = show({
      ...options,
      slack: {
        ...options.slack,
        connected: true,
        available: true,
        teamName: "Acme",
        channelName: "on-call",
      },
    });
    expect(screen.getByText(/#on-call/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Recipient email"), {
      target: { value: "alerts@example.net" },
    });
    fireEvent.click(screen.getByLabelText("Slack"));
    fireEvent.click(screen.getByRole("link", { name: /new alert/i }));
    expect(client.getQueryData(firstAlertChannelsKey("project", "user"))).toEqual({
      slack: true,
      email: "alerts@example.net",
    });
  });

  it("keeps SMTP and Slack setup controls consistent with availability and role", () => {
    show({ ...options, emailAvailable: false, slack: { ...options.slack, canManage: false } });
    expect((screen.getByLabelText("Email") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Email") as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole("link", { name: /connect slack/i })).toBeNull();
    expect(screen.getByText(/ask a workspace admin/i)).toBeTruthy();
  });
});
