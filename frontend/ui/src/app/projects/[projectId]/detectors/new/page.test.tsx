// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, fireEvent, waitFor } from "@testing-library/react";
import { DETECTOR_SYSTEM_DEFAULT_MODEL_ID } from "@traceroot/core/llm-providers";
import { getTemplate } from "@/features/detectors/templates";

import { ApiError } from "@/lib/api/client";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  mutateAsync: vi.fn().mockResolvedValue({ id: "det-1" }),
  selectorProps: null as Record<string, unknown> | null,
  editedConditions: [] as Array<Record<string, unknown>>,
  createMutationError: null as (Error & { status?: number }) | null,
  resetMutation: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "proj-1" }),
  useRouter: () => ({ push: mocks.push }),
}));
vi.mock("@/features/detectors/hooks/use-detectors", () => ({
  useCreateDetector: () => ({
    mutateAsync: mocks.mutateAsync,
    isPending: false,
    isError: mocks.createMutationError !== null,
    error: mocks.createMutationError,
    reset: () => {
      mocks.resetMutation();
      mocks.createMutationError = null;
    },
  }),
}));
vi.mock("@/features/projects/hooks", () => ({
  useProject: () => ({ data: undefined }),
}));
vi.mock("@/features/projects/components", () => ({
  ProjectBreadcrumb: () => null,
}));
vi.mock("@/features/ai-assistant/components/model-selector", () => ({
  ModelSelector: (props: Record<string, unknown>) => {
    mocks.selectorProps = props;
    return null;
  },
}));
// Stands in for the filter editor: the button hands the page the rows a user
// would have built, which is all the page sees of it.
vi.mock("@/features/detectors/components/trigger-editor", () => ({
  TriggerEditor: ({ onChange }: { onChange?: (c: Array<Record<string, unknown>>) => void }) => (
    <button type="button" onClick={() => onChange?.(mocks.editedConditions)}>
      edit filter
    </button>
  ),
}));
vi.mock("@/features/detectors/components/agent-model-link", () => ({
  AgentModelLink: () => null,
}));
// Radix Select renders through a portal; a native <select> drives onValueChange.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value: string;
    onValueChange: (v: string) => void;
    disabled?: boolean;
    children: React.ReactNode;
  }) => (
    <select value={value} disabled={disabled} onChange={(e) => onValueChange(e.target.value)}>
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

import NewDetectorPage from "./page";

afterEach(() => {
  cleanup();
  mocks.mutateAsync.mockClear();
  mocks.push.mockClear();
  mocks.selectorProps = null;
  mocks.editedConditions = [];
  mocks.createMutationError = null;
  mocks.resetMutation.mockClear();
});

const createButton = () =>
  screen.getByRole("button", { name: "Create detector" }) as HTMLButtonElement;
const editFilter = () => fireEvent.click(screen.getByRole("button", { name: "edit filter" }));

describe("NewDetectorPage", () => {
  it("submits the selected template's defaults", async () => {
    render(<NewDetectorPage />);
    fireEvent.click(screen.getByRole("button", { name: "Create detector" }));

    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    const failure = getTemplate("failure")!;
    expect(mocks.mutateAsync).toHaveBeenCalledWith({
      name: "Failure detector",
      template: "failure",
      prompt: failure.prompt,
      outputSchema: failure.outputSchema,
      triggerConditions: failure.defaultConditions,
      sampleRate: 25,
      enabled: true,
      enableRca: true,
      enableSignals: true,
      detectionModel: undefined,
      detectionProvider: undefined,
      detectionSource: "system",
    });
    expect(mocks.push).toHaveBeenCalledWith("/projects/proj-1/detectors");
  });

  it("creates a detector whose RCA runs only on request when Manual is picked", async () => {
    render(<NewDetectorPage />);
    const mode = [...document.querySelectorAll("select")].find((s) =>
      [...s.options].some((o) => o.value === "automatic"),
    ) as HTMLSelectElement;
    expect(mode.value).toBe("automatic");
    expect(screen.getByText("Run the agent when a signal is created or reopened.")).toBeTruthy();
    fireEvent.change(mode, { target: { value: "manual" } });
    expect(screen.getByText("Run the agent from a signal when you need it.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create detector" }));

    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    expect(mocks.mutateAsync.mock.calls[0][0]).toMatchObject({ enableRca: false });
  });

  it("creates a detector that does not group its hits when Generate signals is off", async () => {
    render(<NewDetectorPage />);
    fireEvent.click(document.getElementById("new-detector-signals") as HTMLElement);
    fireEvent.click(screen.getByRole("button", { name: "Create detector" }));

    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    expect(mocks.mutateAsync.mock.calls[0][0]).toMatchObject({ enableSignals: false });
  });

  it("submits user-edited name and prompt over the template defaults", async () => {
    render(<NewDetectorPage />);
    fireEvent.change(screen.getByDisplayValue("Failure detector"), {
      target: { value: "My detector" },
    });
    fireEvent.change(document.querySelector("textarea")!, {
      target: { value: "my prompt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create detector" }));

    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    expect(mocks.mutateAsync.mock.calls[0][0]).toMatchObject({
      name: "My detector",
      prompt: "my prompt",
      template: "failure",
    });
  });

  it("renders the screening-model picker with a system-default model id (no auto-pick)", () => {
    render(<NewDetectorPage />);
    expect(mocks.selectorProps?.defaultModelId).toBe(DETECTOR_SYSTEM_DEFAULT_MODEL_ID);
  });

  it("lets the detector picker offer decision models (TypeSafe)", () => {
    render(<NewDetectorPage />);
    expect(mocks.selectorProps?.allowDecisionModels).toBe(true);
  });
});

describe("NewDetectorPage — an incomplete filter row", () => {
  it("says on screen why Create is blocked", () => {
    render(<NewDetectorPage />);
    mocks.editedConditions = [{ field: "metadata", op: "=", value: "acme", key: " " }];
    editFilter();

    expect(screen.getByText("condition 1 requires a metadata key")).toBeDefined();
    expect(createButton().disabled).toBe(true);
  });
});

describe("NewDetectorPage — the conditions it submits", () => {
  it("submits the metadata key without the whitespace around it", async () => {
    render(<NewDetectorPage />);
    mocks.editedConditions = [{ field: "metadata", op: "=", value: "acme", key: " tenant " }];
    editFilter();
    fireEvent.click(createButton());

    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    expect(mocks.mutateAsync.mock.calls[0][0]).toMatchObject({
      triggerConditions: [{ field: "metadata", op: "=", value: "acme", key: "tenant" }],
    });
  });

  it("submits a typed numeric value as a number", async () => {
    render(<NewDetectorPage />);
    mocks.editedConditions = [{ field: "duration_ms", op: ">", value: "4500" }];
    editFilter();
    fireEvent.click(createButton());

    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    expect(mocks.mutateAsync.mock.calls[0][0]).toMatchObject({
      triggerConditions: [{ field: "duration_ms", op: ">", value: 4500 }],
    });
  });
});

describe("NewDetectorPage — creation error handling", () => {
  it("displays duplicate name error below name field and clears on edit", async () => {
    const errorMsg = "A detector with this name already exists";
    mocks.createMutationError = new ApiError(409, errorMsg);
    mocks.mutateAsync.mockRejectedValueOnce(mocks.createMutationError);

    render(<NewDetectorPage />);
    const nameInput = screen.getByDisplayValue("Failure detector");
    const errorEl = screen.getByText(errorMsg);
    expect(errorEl).toBeDefined();
    expect(nameInput.parentElement?.contains(errorEl)).toBe(true);

    fireEvent.change(nameInput, { target: { value: "New Name" } });
    expect(mocks.resetMutation).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(errorMsg)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Create detector" }));
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalled());
  });

  it("displays unrelated create errors in footer instead of below name field", () => {
    const errorMsg = "Workspace does not have access to selected model";
    mocks.createMutationError = new ApiError(400, errorMsg);

    render(<NewDetectorPage />);
    const nameInput = screen.getByDisplayValue("Failure detector");
    const errorEl = screen.getByText(errorMsg);
    expect(errorEl).toBeDefined();
    expect(nameInput.parentElement?.contains(errorEl)).toBe(false);
  });
});

describe("NewDetectorPage — rule detectors", () => {
  it("shows the rule instead of a model and a prompt, and submits it without model fields", async () => {
    render(<NewDetectorPage />);
    fireEvent.click(screen.getByRole("button", { name: "Missing data" }));

    expect(screen.queryByPlaceholderText("Describe what to detect...")).toBeNull();
    expect(screen.queryByText("Used to evaluate each trace for this detector.")).toBeNull();
    const rule = screen.getByLabelText("Rule") as HTMLTextAreaElement;
    expect(JSON.parse(rule.value)).toEqual(getTemplate("missing_data")!.ruleConfig);

    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    const input = mocks.mutateAsync.mock.calls[0][0];
    expect(input).toMatchObject({
      name: "Missing data detector",
      template: "missing_data",
      type: "rule",
      prompt: "",
      ruleConfig: getTemplate("missing_data")!.ruleConfig,
      enableRca: true,
    });
    expect(input).not.toHaveProperty("detectionModel");
    expect(input).not.toHaveProperty("detectionSource");
  });

  it("blocks Create and says why while the rule is invalid", () => {
    render(<NewDetectorPage />);
    fireEvent.click(screen.getByRole("button", { name: "Missing data" }));
    fireEvent.change(screen.getByLabelText("Rule"), { target: { value: '{"conditions": []}' } });
    expect(createButton().disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe(
      "ruleConfig.conditions must be a non-empty array",
    );
  });

  it("lets Blank start a custom rule detector", async () => {
    render(<NewDetectorPage />);
    fireEvent.click(screen.getByRole("button", { name: "Blank" }));
    fireEvent.change(screen.getByPlaceholderText("e.g. error detector"), {
      target: { value: "Rule" },
    });
    fireEvent.click(screen.getByRole("radio", { name: "Rule checks the spans" }));
    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    expect(mocks.mutateAsync.mock.calls[0][0]).toMatchObject({ template: "blank", type: "rule" });
  });
});
