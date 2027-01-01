// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ImpersonationError } from "@/lib/api/errors";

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

// Radix Select renders through a portal and is flaky in jsdom; mock it to a
// native <select> so we can drive onValueChange directly, matching the
// pattern used in DetectorsTab.test.tsx.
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

import { curatedModelsFor, getBaseUrlPayload, ModelProvidersTab } from "./ModelProvidersTab";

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

describe("ModelProvidersTab - Test Connection error display", () => {
  it("explains a delete denial and clears it on dismissal", async () => {
    mocks.getModelProviders.mockResolvedValue({
      byokEnabled: true,
      providers: [
        {
          id: "provider-1",
          adapter: "openai",
          provider: "OpenAI",
          keyPreview: "sk-...",
          customModels: [],
          enabled: true,
        },
      ],
    });
    mocks.deleteModelProvider.mockRejectedValue(
      new ImpersonationError("Providers cannot be deleted while impersonating."),
    );
    renderTab();
    await screen.findByRole("button", { name: "Edit" });
    const open = () =>
      fireEvent.click(within(screen.getAllByRole("row")[1]).getAllByRole("button").at(-1)!);
    open();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect((await screen.findByRole("alert")).textContent).toContain("while impersonating");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    open();
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("shows an impersonation restriction, not a connection failure", async () => {
    const message = "Providers cannot be tested while impersonating, including as an admin.";
    mocks.testModelProvider.mockRejectedValue(new ImpersonationError(message));
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /add provider/i }));
    fireEvent.change(screen.getByRole("combobox", { name: /adapter/i }), {
      target: { value: "openai" },
    });
    fireEvent.change(screen.getByPlaceholderText("sk-..."), { target: { value: "k" } });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByText("Connection failed")).toBeNull();
  });
  it("renders the error in its own block below the button on failure, not inline", async () => {
    mocks.testModelProvider.mockResolvedValue({ success: false, error: "Invalid API key" });
    renderTab();

    fireEvent.click(await screen.findByRole("button", { name: /add provider/i }));
    fireEvent.change(screen.getByRole("combobox", { name: /adapter/i }), {
      target: { value: "openai" },
    });
    fireEvent.change(screen.getByPlaceholderText("sk-..."), {
      target: { value: "bad-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    const errorText = await screen.findByText("Invalid API key");
    // The error lives in its own block, not the same inline row as the button.
    const button = screen.getByRole("button", { name: /test connection/i });
    expect(button.parentElement?.contains(errorText)).toBe(false);
  });

  it("renders a non-auth failure as a headline with the raw provider text demoted to a detail line", async () => {
    mocks.testModelProvider.mockResolvedValue({
      success: false,
      error: "Connection failed",
      detail: "HTTP 500: Internal Server Error",
    });
    renderTab();

    fireEvent.click(await screen.findByRole("button", { name: /add provider/i }));
    fireEvent.change(screen.getByRole("combobox", { name: /adapter/i }), {
      target: { value: "openai" },
    });
    fireEvent.change(screen.getByPlaceholderText("sk-..."), { target: { value: "k" } });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    const headline = await screen.findByText("Connection failed");
    const detail = screen.getByText("HTTP 500: Internal Server Error");
    // The raw provider text is a sibling of the headline, styled as secondary.
    expect(detail).not.toBe(headline);
    expect(detail.className).toContain("text-muted-foreground");
  });

  it("surfaces a failed request itself, rather than leaving the user with no result", async () => {
    mocks.testModelProvider.mockRejectedValue(new Error("Failed to fetch"));
    renderTab();

    fireEvent.click(await screen.findByRole("button", { name: /add provider/i }));
    fireEvent.change(screen.getByRole("combobox", { name: /adapter/i }), {
      target: { value: "openai" },
    });
    fireEvent.change(screen.getByPlaceholderText("sk-..."), { target: { value: "k" } });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    expect(await screen.findByText("Connection failed")).toBeTruthy();
    expect(screen.getByText("Failed to fetch")).toBeTruthy();
  });

  it("shows Connected inline next to the button on success, not the error block", async () => {
    mocks.testModelProvider.mockResolvedValue({ success: true });
    renderTab();

    fireEvent.click(await screen.findByRole("button", { name: /add provider/i }));
    fireEvent.change(screen.getByRole("combobox", { name: /adapter/i }), {
      target: { value: "openai" },
    });
    fireEvent.change(screen.getByPlaceholderText("sk-..."), {
      target: { value: "good-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: /test connection/i }));

    await waitFor(() => expect(screen.getByText("Connected")).toBeTruthy());
    const button = screen.getByRole("button", { name: /test connection/i });
    const connectedText = screen.getByText("Connected");
    expect(button.parentElement?.contains(connectedText)).toBe(true);
    expect(screen.queryByText(/invalid api key/i)).toBeNull();
  });
});

describe("ModelProvidersTab", () => {
  describe("getBaseUrlPayload", () => {
    it("omits empty Base URL in create mode", () => {
      expect(getBaseUrlPayload("", false)).toEqual({});
      expect(getBaseUrlPayload("   ", false)).toEqual({});
    });

    it("sends null when Base URL is cleared in edit mode", () => {
      expect(getBaseUrlPayload("", true)).toEqual({ baseUrl: null });
    });

    it("trims a provided Base URL", () => {
      expect(getBaseUrlPayload(" https://example.com/v1testing ", false)).toEqual({
        baseUrl: "https://example.com/v1testing",
      });
    });
  });

  describe("curatedModelsFor", () => {
    it("offers the catalog for the adapter's own endpoint", () => {
      expect(curatedModelsFor("openai", "")?.some((m) => m.id === "o3")).toBe(true);
      expect(curatedModelsFor("openai", " https://api.openai.com/v1/ ")).not.toBeNull();
      expect(curatedModelsFor("anthropic", "https://api.anthropic.com/")).not.toBeNull();
      expect(
        curatedModelsFor("google", "https://generativelanguage.googleapis.com/v1beta"),
      ).not.toBeNull();
    });

    it("takes a typed model ID once the Base URL points somewhere else", () => {
      expect(curatedModelsFor("openai", "http://localhost:11434/v1")).toBeNull();
      expect(curatedModelsFor("anthropic", "https://proxy.example.com")).toBeNull();
    });

    it("keeps free text for pass-through adapters", () => {
      expect(curatedModelsFor("openrouter", "")).toBeNull();
    });
  });

  it("saves a typed model ID for an OpenAI provider with a custom Base URL", async () => {
    mocks.getModelProviders.mockResolvedValue({
      byokEnabled: true,
      providers: [
        {
          id: "provider-1",
          adapter: "openai",
          provider: "Ollama",
          keyPreview: "ollama",
          baseUrl: "http://localhost:11434/v1",
          customModels: ["qwen3:4b"],
          withDefaultModels: true,
          config: null,
          enabled: true,
          createdBy: "user-1",
          createTime: "2026-06-17T00:00:00.000Z",
          updateTime: "2026-06-17T00:00:00.000Z",
        },
      ],
    });
    mocks.updateModelProvider.mockResolvedValue({ id: "provider-1" });

    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));

    // The saved ID shows as itself, not as an "(Unsupported)" dropdown entry.
    const modelInput = screen.getByDisplayValue("qwen3:4b");
    expect(modelInput.tagName).toBe("INPUT");
    fireEvent.change(modelInput, { target: { value: "llama3.2:3b" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(mocks.updateModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.updateModelProvider).toHaveBeenCalledWith(
      "ws-1",
      "provider-1",
      expect.objectContaining({ customModels: ["llama3.2:3b"] }),
    );
  });

  it("keeps a row's protocol pick while its typed model ID changes", async () => {
    mocks.getModelProviders.mockResolvedValue({
      byokEnabled: true,
      providers: [
        {
          id: "provider-1",
          adapter: "openai",
          provider: "Ollama",
          keyPreview: "ollama",
          baseUrl: "http://localhost:11434/v1",
          customModels: ["qwen3:4b"],
          withDefaultModels: true,
          config: { modelProtocols: { "qwen3:4b": "openai-completions" } },
          enabled: true,
          createdBy: "user-1",
          createTime: "2026-06-17T00:00:00.000Z",
          updateTime: "2026-06-17T00:00:00.000Z",
        },
      ],
    });
    mocks.updateModelProvider.mockResolvedValue({ id: "provider-1" });

    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));

    // Typing goes through intermediate IDs; the Chat Completions pick must follow the row.
    const modelInput = screen.getByDisplayValue("qwen3:4b");
    fireEvent.change(modelInput, { target: { value: "llama" } });
    fireEvent.change(modelInput, { target: { value: "llama3.2:3b" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(mocks.updateModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.updateModelProvider).toHaveBeenCalledWith(
      "ws-1",
      "provider-1",
      expect.objectContaining({
        customModels: ["llama3.2:3b"],
        config: { modelProtocols: { "llama3.2:3b": "openai-completions" } },
      }),
    );
  });

  it("sends null when a saved Base URL is cleared in edit mode", async () => {
    mocks.getModelProviders.mockResolvedValue({
      byokEnabled: true,
      providers: [
        {
          id: "provider-1",
          adapter: "google",
          provider: "Google Gemini",
          keyPreview: "sk-...",
          baseUrl: "https://example.com/v1testing",
          customModels: [],
          withDefaultModels: true,
          config: null,
          enabled: true,
          createdBy: "user-1",
          createTime: "2026-06-17T00:00:00.000Z",
          updateTime: "2026-06-17T00:00:00.000Z",
        },
      ],
    });
    mocks.updateModelProvider.mockResolvedValue({ id: "provider-1" });

    renderTab();

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const baseUrlInput = screen.getByDisplayValue("https://example.com/v1testing");
    fireEvent.change(baseUrlInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(mocks.updateModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.updateModelProvider).toHaveBeenCalledWith(
      "ws-1",
      "provider-1",
      expect.objectContaining({ baseUrl: null }),
    );
  });

  it("trims Base URL when testing a provider", async () => {
    mocks.getModelProviders.mockResolvedValue({
      byokEnabled: true,
      providers: [
        {
          id: "provider-1",
          adapter: "google",
          provider: "Google Gemini",
          keyPreview: "sk-...",
          baseUrl: "https://example.com/v1testing",
          customModels: [],
          withDefaultModels: true,
          config: null,
          enabled: true,
          createdBy: "user-1",
          createTime: "2026-06-17T00:00:00.000Z",
          updateTime: "2026-06-17T00:00:00.000Z",
        },
      ],
    });
    mocks.testModelProvider.mockResolvedValue({ success: true });

    renderTab();

    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const baseUrlInput = screen.getByDisplayValue("https://example.com/v1testing");
    fireEvent.change(baseUrlInput, { target: { value: " https://example.com/v1testing " } });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

    await waitFor(() => expect(mocks.testModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.testModelProvider).toHaveBeenCalledWith(
      "ws-1",
      expect.objectContaining({ baseUrl: "https://example.com/v1testing" }),
    );
  });

  it("adds the adapter default first, then the first unused catalog model", async () => {
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /add provider/i }));
    fireEvent.change(screen.getByRole("combobox", { name: /adapter/i }), {
      target: { value: "anthropic" },
    });

    const addModel = screen.getByRole("button", { name: /add model/i });
    fireEvent.click(addModel);
    fireEvent.click(addModel);

    // Every mocked Select is a combobox; the model rows are the ones offering Claude models.
    const modelValues = screen
      .getAllByRole("combobox")
      .filter((el) =>
        Array.from((el as HTMLSelectElement).options).some((o) => o.value.startsWith("claude-")),
      )
      .map((el) => (el as HTMLSelectElement).value);
    expect(modelValues).toEqual(["claude-opus-5-5", "claude-fable-5-2"]);
  });

  it("shows the catalog protocol for an o-series model and persists an explicit Responses pick", async () => {
    mocks.getModelProviders.mockResolvedValue({
      byokEnabled: true,
      providers: [
        {
          id: "provider-1",
          adapter: "openai",
          provider: "OpenAI",
          keyPreview: "sk-...",
          baseUrl: null,
          customModels: ["o3"],
          withDefaultModels: true,
          config: null, // saved before any override existed
          enabled: true,
          createdBy: "user-1",
          createTime: "2026-06-17T00:00:00.000Z",
          updateTime: "2026-06-17T00:00:00.000Z",
        },
      ],
    });
    mocks.updateModelProvider.mockResolvedValue({ id: "provider-1" });

    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));

    // The protocol select is the one offering the two OpenAI protocols. With no
    // override it must show what the resolver will actually use for o3.
    const protocolSelect = screen
      .getAllByRole("combobox")
      .find((el) =>
        Array.from((el as HTMLSelectElement).options).some((o) => o.value === "openai-completions"),
      ) as HTMLSelectElement;
    expect(protocolSelect.value).toBe("openai-completions");

    // Choosing Responses for o3 differs from its effective default, so it is persisted.
    fireEvent.change(protocolSelect, { target: { value: "openai-responses" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await waitFor(() => expect(mocks.updateModelProvider).toHaveBeenCalledTimes(1));
    expect(mocks.updateModelProvider).toHaveBeenCalledWith(
      "ws-1",
      "provider-1",
      expect.objectContaining({ config: { modelProtocols: { o3: "openai-responses" } } }),
    );
  });

  it("drops a stale in-flight probe result if Base URL is edited before it settles", async () => {
    mocks.getModelProviders.mockResolvedValue({
      byokEnabled: true,
      providers: [
        {
          id: "provider-1",
          adapter: "google",
          provider: "Google Gemini",
          keyPreview: "sk-...",
          baseUrl: "https://example.com/v1testing",
          customModels: [],
          withDefaultModels: true,
          config: null,
          enabled: true,
          createdBy: "user-1",
          createTime: "2026-06-17T00:00:00.000Z",
          updateTime: "2026-06-17T00:00:00.000Z",
        },
      ],
    });

    let resolveProbe!: (res: { success: boolean }) => void;
    mocks.testModelProvider.mockReturnValue(
      new Promise<{ success: boolean }>((resolve) => {
        resolveProbe = resolve;
      }),
    );

    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(mocks.testModelProvider).toHaveBeenCalledTimes(1));

    const baseUrlInput = screen.getByDisplayValue("https://example.com/v1testing");
    fireEvent.change(baseUrlInput, { target: { value: "https://unreachable.example" } });

    await act(async () => {
      resolveProbe({ success: true });
    });

    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("omits baseUrl when testing a provider edited with a blank Base URL", async () => {
    mocks.getModelProviders.mockResolvedValue({
      byokEnabled: true,
      providers: [
        {
          id: "provider-1",
          adapter: "mistral",
          provider: "Mistral",
          keyPreview: "sk-...",
          baseUrl: null,
          customModels: [],
          withDefaultModels: true,
          config: null,
          enabled: true,
          createdBy: "user-1",
          createTime: "2026-06-17T00:00:00.000Z",
          updateTime: "2026-06-17T00:00:00.000Z",
        },
      ],
    });
    mocks.testModelProvider.mockResolvedValue({ success: true });

    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(mocks.testModelProvider).toHaveBeenCalledTimes(1));

    const [, payload] = mocks.testModelProvider.mock.calls[0];
    expect(payload).toEqual({
      adapter: "mistral",
      providerId: "provider-1",
    });
    expect("baseUrl" in payload).toBe(false);
  });
});

it("associates provider credentials with their visible labels", async () => {
  renderTab();
  fireEvent.click(await screen.findByRole("button", { name: "Add provider" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByRole("combobox", { name: "adapter" }), {
    target: { value: "openai" },
  });
  expect(dialog.getByLabelText("Provider name")).toBeTruthy();
  expect(dialog.getByLabelText("API key")).toBeTruthy();
  expect(dialog.getByLabelText("Base URL (optional)")).toBeTruthy();
  fireEvent.change(dialog.getAllByRole("combobox", { name: "adapter" })[0], {
    target: { value: "amazon-bedrock" },
  });
  expect(dialog.getByLabelText("Access key ID")).toBeTruthy();
  expect(dialog.getByLabelText("Secret access key")).toBeTruthy();
  expect(dialog.getByLabelText("Region")).toBeTruthy();
});
