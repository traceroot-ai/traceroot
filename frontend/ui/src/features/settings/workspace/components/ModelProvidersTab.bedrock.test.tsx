// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mocks = vi.hoisted(() => ({
  getModelProviders: vi.fn(),
  createModelProvider: vi.fn(),
  updateModelProvider: vi.fn(),
  deleteModelProvider: vi.fn(),
  testModelProvider: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  getModelProviders: mocks.getModelProviders,
  createModelProvider: mocks.createModelProvider,
  updateModelProvider: mocks.updateModelProvider,
  deleteModelProvider: mocks.deleteModelProvider,
  testModelProvider: mocks.testModelProvider,
}));

// Same native <select> stand-in for Radix Select as ModelProvidersTab.test.tsx.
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
      aria-label="adapter"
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

import { ModelProvidersTab } from "./ModelProvidersTab";

// One character over the routes' 2048-character Base URL limit.
const OVER_LIMIT_BASE_URL = "https://bedrock.example.com/".padEnd(2049, "a");
const PROXY_BASE_URL = "https://proxy.example.com/v1";

const savedProvider = {
  id: "provider-1",
  adapter: "amazon-bedrock",
  provider: "Amazon Bedrock",
  keyPreview: "AKIA...",
  baseUrl: OVER_LIMIT_BASE_URL,
  customModels: [],
  withDefaultModels: true,
  config: { awsRegion: "us-west-2" },
  enabled: true,
  createdBy: "user-1",
  createTime: "2026-06-17T00:00:00.000Z",
  updateTime: "2026-06-17T00:00:00.000Z",
};

function renderTab() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <ModelProvidersTab workspaceId="ws-1" />
    </QueryClientProvider>,
  );
}

async function editSavedBedrockProvider() {
  mocks.getModelProviders.mockResolvedValue({ byokEnabled: true, providers: [savedProvider] });
  renderTab();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByLabelText("Use default AWS credential chain"));
}

async function addBedrockAfterTypingBaseUrl() {
  renderTab();
  fireEvent.click(await screen.findByRole("button", { name: /add provider/i }));
  fireEvent.change(screen.getByRole("combobox", { name: /adapter/i }), {
    target: { value: "openai" },
  });
  fireEvent.change(screen.getByLabelText("Base URL (optional)"), {
    target: { value: PROXY_BASE_URL },
  });
  fireEvent.change(screen.getByRole("combobox", { name: /adapter/i }), {
    target: { value: "amazon-bedrock" },
  });
  fireEvent.click(screen.getByLabelText("Use default AWS credential chain"));
}

beforeEach(() => {
  mocks.getModelProviders.mockResolvedValue({ byokEnabled: true, providers: [] });
});

afterEach(() => {
  cleanup();
  mocks.getModelProviders.mockReset();
  mocks.createModelProvider.mockReset();
  mocks.updateModelProvider.mockReset();
  mocks.deleteModelProvider.mockReset();
  mocks.testModelProvider.mockReset();
});

describe("ModelProvidersTab - Bedrock Base URL", () => {
  it("leaves a stored over-length Base URL out of a Bedrock rename", async () => {
    mocks.updateModelProvider.mockResolvedValue({ id: "provider-1" });
    await editSavedBedrockProvider();

    fireEvent.change(screen.getByLabelText("Provider name"), {
      target: { value: "Bedrock prod" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(mocks.updateModelProvider).toHaveBeenCalledTimes(1));
    const [, providerId, input] = mocks.updateModelProvider.mock.calls[0];
    expect(providerId).toBe("provider-1");
    expect(input).toMatchObject({ provider: "Bedrock prod", useDefaultCredentials: true });
    expect(input).not.toHaveProperty("baseUrl");
  });

  it("leaves a stored over-length Base URL out of a Bedrock connection test", async () => {
    mocks.testModelProvider.mockResolvedValue({ success: true });
    await editSavedBedrockProvider();

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

    await waitFor(() => expect(mocks.testModelProvider).toHaveBeenCalledTimes(1));
    const [, input] = mocks.testModelProvider.mock.calls[0];
    expect(input).toMatchObject({ adapter: "amazon-bedrock", useDefaultCredentials: true });
    expect(input).not.toHaveProperty("baseUrl");
  });

  it("leaves a Base URL typed under another adapter out of a new Bedrock provider", async () => {
    mocks.createModelProvider.mockResolvedValue({ id: "provider-2" });
    await addBedrockAfterTypingBaseUrl();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(mocks.createModelProvider).toHaveBeenCalledTimes(1));
    const [, input] = mocks.createModelProvider.mock.calls[0];
    expect(input).toMatchObject({ adapter: "amazon-bedrock", useDefaultCredentials: true });
    expect(input).not.toHaveProperty("baseUrl");
  });

  it("leaves a Base URL typed under another adapter out of a Bedrock connection test", async () => {
    mocks.testModelProvider.mockResolvedValue({ success: true });
    await addBedrockAfterTypingBaseUrl();

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

    await waitFor(() => expect(mocks.testModelProvider).toHaveBeenCalledTimes(1));
    const [, input] = mocks.testModelProvider.mock.calls[0];
    expect(input).toMatchObject({ adapter: "amazon-bedrock", useDefaultCredentials: true });
    expect(input).not.toHaveProperty("baseUrl");
  });

  it("still sends the Base URL on test and edit for an adapter that shows the field", async () => {
    mocks.getModelProviders.mockResolvedValue({
      byokEnabled: true,
      providers: [
        {
          ...savedProvider,
          adapter: "openai",
          provider: "OpenAI",
          keyPreview: "sk-...",
          baseUrl: PROXY_BASE_URL,
          config: null,
        },
      ],
    });
    mocks.testModelProvider.mockResolvedValue({ success: true });
    mocks.updateModelProvider.mockResolvedValue({ id: "provider-1" });
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(mocks.testModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.testModelProvider).toHaveBeenCalledWith(
      "ws-1",
      expect.objectContaining({ baseUrl: PROXY_BASE_URL }),
    );

    fireEvent.change(screen.getByLabelText("Provider name"), {
      target: { value: "OpenAI proxy" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(mocks.updateModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.updateModelProvider).toHaveBeenCalledWith(
      "ws-1",
      "provider-1",
      expect.objectContaining({ provider: "OpenAI proxy", baseUrl: PROXY_BASE_URL }),
    );
  });

  it("shows an empty Region field for a Bedrock provider saved without one and blocks saving until entered", async () => {
    mocks.getModelProviders.mockResolvedValue({
      byokEnabled: true,
      providers: [{ ...savedProvider, config: null }],
    });
    mocks.updateModelProvider.mockResolvedValue({ id: "provider-1" });
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));

    const regionInput = screen.getByLabelText("Region") as HTMLInputElement;
    expect(regionInput.value).toBe("");
    expect(screen.getByText("AWS region is required for AWS Bedrock providers.")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Use default AWS credential chain"));
    const updateBtn = screen.getByRole("button", { name: "Update" }) as HTMLButtonElement;
    expect(updateBtn.disabled).toBe(true);

    fireEvent.change(regionInput, { target: { value: "eu-west-1" } });
    expect(updateBtn.disabled).toBe(false);
    fireEvent.click(updateBtn);
    await waitFor(() => expect(mocks.updateModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.updateModelProvider).toHaveBeenCalledWith(
      "ws-1",
      "provider-1",
      expect.objectContaining({ awsRegion: "eu-west-1" }),
    );
  });

  it("displays refusal errors from Bedrock test connection and save", async () => {
    const tempErr =
      "Temporary AWS credentials (ASIA...) are not supported. Use a long-term access key (AKIA...) or the default AWS credential chain.";
    mocks.testModelProvider.mockResolvedValue({ success: false, error: tempErr });
    mocks.createModelProvider.mockRejectedValue(new Error(tempErr));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /add provider/i }));
    fireEvent.change(screen.getByRole("combobox", { name: /adapter/i }), {
      target: { value: "amazon-bedrock" },
    });
    fireEvent.change(screen.getByLabelText("Access key ID"), { target: { value: "ASIAEXAMPLE" } });
    fireEvent.change(screen.getByLabelText("Secret access key"), { target: { value: "secret" } });

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(tempErr)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getAllByText(tempErr).length).toBe(2));
  });

  it("blocks Save and Test for invalid AWS region formats and accepts FIPS regions", async () => {
    const invalidErr =
      "Invalid AWS region format. Use an AWS region such as us-east-1, us-gov-west-1, or a FIPS region (fips-us-east-1 or us-east-1-fips).";
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /add provider/i }));
    fireEvent.change(screen.getByRole("combobox", { name: /adapter/i }), {
      target: { value: "amazon-bedrock" },
    });
    fireEvent.click(screen.getByLabelText("Use default AWS credential chain"));

    const regionInput = screen.getByLabelText("Region") as HTMLInputElement;
    const saveBtn = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    const testBtn = screen.getByRole("button", { name: "Test connection" }) as HTMLButtonElement;

    fireEvent.change(regionInput, { target: { value: "not-a-region" } });
    expect(screen.getByText(invalidErr)).toBeTruthy();
    expect(saveBtn.disabled).toBe(true);
    expect(testBtn.disabled).toBe(true);

    fireEvent.change(regionInput, { target: { value: "fips-us-east-1" } });
    expect(screen.queryByText(invalidErr)).toBeNull();
    expect(saveBtn.disabled).toBe(false);
    expect(testBtn.disabled).toBe(false);

    fireEvent.change(regionInput, { target: { value: "us-east-1-fips" } });
    expect(screen.queryByText(invalidErr)).toBeNull();
    expect(saveBtn.disabled).toBe(false);
    expect(testBtn.disabled).toBe(false);
  });
});
