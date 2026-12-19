// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import { render, cleanup, screen, fireEvent } from "@testing-library/react";
import { ApiError } from "@/lib/api/client";
import type { Loop } from "../hooks/use-loops";

const LUNA = { model: "gpt-6-luna", provider: "OpenAI", source: "system", adapter: "openai" };
const GPT55 = { model: "gpt-5.5", provider: "OpenAI", source: "system", adapter: "openai" };

const mocks = vi.hoisted(() => ({
  project: undefined as Record<string, unknown> | undefined,
  defaults: { loopDefault: null as unknown, agentDefault: null as unknown, isPending: false },
  zone: "Europe/Berlin" as string | null,
}));

vi.mock("@/features/projects/hooks", () => ({ useProject: () => ({ data: mocks.project }) }));
vi.mock("../hooks/use-loops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/use-loops")>();
  return {
    ...actual,
    useLoopModelDefaults: () => mocks.defaults,
  };
});
vi.mock("../hooks/use-now", () => ({ useBrowserTimezone: () => mocks.zone }));
// The picker's own behaviour is its own test; here it hands the form a selection.
vi.mock("@/features/ai-assistant/components/model-selector", () => ({
  ModelSelector: (props: {
    value: Record<string, string>;
    onChange: (v: Record<string, string>) => void;
    defaultModelId?: string;
  }) => {
    const { value, onChange } = props;
    // The real picker reconciles a selection it matches without a click: it backfills
    // the adapter, and the provider a legacy selection lacks.
    useEffect(() => {
      if (value.model && value.adapter !== "backfilled") {
        onChange({ ...value, provider: value.provider || "Backfilled", adapter: "backfilled" });
      }
    }, [value, onChange]);
    return (
      <>
        <span data-testid="picked">{JSON.stringify(value)}</span>
        <span data-testid="default-model">{props.defaultModelId ?? ""}</span>
        <button
          type="button"
          onClick={() =>
            onChange({ model: "gpt-5.4", provider: "My OpenAI", source: "byok", adapter: "openai" })
          }
        >
          pick byok
        </button>
      </>
    );
  },
}));
vi.mock("./schedule-section", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./schedule-section")>();
  return {
    ...actual,
    ScheduleSection: ({
      value,
      onChange,
      nextRunAt,
    }: {
      value: unknown;
      onChange: (v: unknown) => void;
      nextRunAt?: string | null;
    }) => (
      <>
        <span data-testid="draft">{JSON.stringify(value)}</span>
        <span data-testid="scheduled">{nextRunAt ?? ""}</span>
        <button
          type="button"
          onClick={() => onChange({ ...(value as object), timezone: "Mars/Olympus" })}
        >
          break schedule
        </button>
        <button
          type="button"
          onClick={() => onChange({ ...(value as object), kind: "interval", intervalHours: 4 })}
        >
          every 4 hours
        </button>
      </>
    ),
  };
});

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

import { LOOP_INSTRUCTIONS_REQUIRED, LOOP_NAME_TAKEN } from "@traceroot/core/loops/pure";
import { LoopForm, type LoopFormValues } from "./loop-form";
import { loopModelDefaults } from "../hooks/use-loops";
import type { LLMModelsResponse } from "@/lib/api";

afterEach(cleanup);
beforeEach(() => {
  mocks.project = {
    workspace_id: "ws-1",
    rca_model: "claude-opus-4-1",
    rca_provider: "anthropic",
    rca_source: "system",
  };
  mocks.defaults = { loopDefault: LUNA, agentDefault: GPT55, isPending: false };
  mocks.zone = "Europe/Berlin";
});

function setup(props: Partial<React.ComponentProps<typeof LoopForm>> = {}) {
  const onSubmit = vi.fn<(v: LoopFormValues) => void>();
  render(
    <LoopForm
      projectId="proj-1"
      isPending={false}
      error={null}
      onErrorReset={() => {}}
      onSubmit={onSubmit}
      onCancel={() => {}}
      {...props}
    />,
  );
  return onSubmit;
}
const submit = () =>
  fireEvent.click(screen.getByRole("button", { name: /^(Create loop|Save loop)$/ }));

/** The Root cause analysis select: "automatic" or "manual". */
const rcaMode = () =>
  [...document.querySelectorAll("select")].find((s) =>
    [...s.options].some((o) => o.value === "automatic"),
  ) as HTMLSelectElement;

const loop = (over: Partial<Loop> = {}): Loop =>
  ({
    id: "l1",
    name: "Release regressions",
    template: null,
    instructions: "compare releases",
    schedule: { kind: "weekly", weekday: 2, hour: 7, timezone: "UTC" },
    dryRun: true,
    lookbackHours: 36,
    enableRca: false,
    model: null,
    provider: null,
    source: null,
    ...over,
  }) as Loop;

describe("create", () => {
  it("starts on the first template, named for it, with its schedule in the browser's zone", () => {
    setup();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Coding agents");
    expect(screen.getByRole("button", { name: "Coding agents" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(JSON.parse(screen.getByTestId("draft").textContent!)).toMatchObject({
      kind: "daily",
      hour: 9,
      timezone: "Europe/Berlin",
    });
  });

  it("starts a new Loop on the latest default model, not the project's Agent model", () => {
    const onSubmit = setup();
    // The picker shows the default as its default row, as it does the project's.
    expect(JSON.parse(screen.getByTestId("picked").textContent!)).toMatchObject({ model: "" });
    expect(screen.getByTestId("default-model").textContent).toBe("gpt-6-luna");
    expect(screen.getByText(/Starts on the latest default model/)).toBeTruthy();
    submit();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-6-luna",
        provider: "OpenAI",
        source: "system",
        template: "coding-agents",
        lookbackHours: 720,
      }),
    );
  });

  it("drops the default-model hint once another model is picked", () => {
    setup();
    expect(screen.getByText(/Starts on the latest default model/)).toBeTruthy();
    fireEvent.click(screen.getByText("pick byok"));
    expect(screen.queryByText(/Starts on the latest default model/)).toBeNull();
    expect(screen.queryByText(/Pick another/)).toBeNull();
  });

  it("follows the project's Agent model when the workspace does not offer the default", () => {
    mocks.defaults = { loopDefault: null, agentDefault: GPT55, isPending: false };
    const onSubmit = setup();
    // The picker shows the project's Agent model as its default row, and stores nothing.
    expect(JSON.parse(screen.getByTestId("picked").textContent!)).toMatchObject({ model: "" });
    expect(screen.getByTestId("default-model").textContent).toBe("claude-opus-4-1");
    expect(screen.getByText(/Follows the project's Agent model/)).toBeTruthy();
    submit();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ model: null, provider: null, source: null }),
    );
  });

  it("waits for the model list before a create", () => {
    mocks.defaults = { loopDefault: null, agentDefault: null, isPending: true };
    setup();
    expect(
      (screen.getByRole("button", { name: "Create loop" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("caps the name at the route's limit", () => {
    setup();
    expect((screen.getByLabelText("Name") as HTMLInputElement).maxLength).toBe(80);
  });

  it("renders in UTC until the browser's zone is known, then moves the schedule to it", () => {
    mocks.zone = null;
    const props = {
      projectId: "proj-1",
      isPending: false,
      error: null,
      onErrorReset: () => {},
      onSubmit: () => {},
      onCancel: () => {},
    };
    const { rerender } = render(<LoopForm {...props} />);
    expect(JSON.parse(screen.getByTestId("draft").textContent!)).toMatchObject({
      timezone: "UTC",
    });
    mocks.zone = "Asia/Tokyo";
    rerender(<LoopForm {...props} />);
    expect(JSON.parse(screen.getByTestId("draft").textContent!)).toMatchObject({
      kind: "daily",
      hour: 9,
      timezone: "Asia/Tokyo",
    });
  });

  it("saves a picked BYOK model with source byok and its provider", () => {
    const onSubmit = setup();
    fireEvent.click(screen.getByText("pick byok"));
    submit();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gpt-5.4", provider: "My OpenAI", source: "byok" }),
    );
  });

  it("sends the schedule the section built, and the dry-run switch", () => {
    const onSubmit = setup();
    fireEvent.click(screen.getByText("every 4 hours"));
    fireEvent.click(screen.getByRole("switch"));
    submit();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ schedule: { kind: "interval", intervalHours: 4 }, dryRun: true }),
    );
  });

  it("pre-fills the template's instructions, swaps them with the template, and keeps edits", () => {
    setup();
    const box = () => screen.getByLabelText("Instructions") as HTMLTextAreaElement;
    expect(box().value).toContain("first thing that went wrong");
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    expect(box().value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Coding agents" }));
    expect(box().value).toContain("first thing that went wrong");
    fireEvent.change(box(), { target: { value: "my own" } });
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    expect(box().value).toBe("my own");
  });

  it("offers a second template with its own instructions", () => {
    const onSubmit = setup();
    fireEvent.click(screen.getByRole("button", { name: "Cost drivers" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Cost drivers");
    expect((screen.getByLabelText("Instructions") as HTMLTextAreaElement).value).toContain(
      "where this project's model spend is going",
    );
    submit();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ template: "cost-drivers", lookbackHours: 720 }),
    );
  });

  it("needs instructions for every loop, templated or Custom, and says so", () => {
    setup();
    const create = screen.getByRole("button", { name: "Create loop" }) as HTMLButtonElement;
    const box = screen.getByLabelText("Instructions");
    expect(create.disabled).toBe(false);
    expect(screen.queryByText(LOOP_INSTRUCTIONS_REQUIRED)).toBeNull();
    // Clearing a template's pre-filled prompt blocks Create too.
    fireEvent.change(box, { target: { value: "   " } });
    expect(create.disabled).toBe(true);
    expect(screen.getByText(LOOP_INSTRUCTIONS_REQUIRED).id).toBe(
      box.getAttribute("aria-describedby"),
    );
    expect(box.getAttribute("aria-invalid")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    expect(create.disabled).toBe(true);
    // The name followed the template and is now empty for Custom.
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Timeouts" } });
    expect(create.disabled).toBe(true);
    fireEvent.change(box, { target: { value: "Find timeouts" } });
    expect(create.disabled).toBe(false);
    expect(screen.queryByText(LOOP_INSTRUCTIONS_REQUIRED)).toBeNull();
  });

  it("keeps a name the person typed when the template changes", () => {
    setup();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "My Loop" } });
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("My Loop");
  });

  it("keeps a schedule the person set when the template changes", () => {
    const onSubmit = setup();
    fireEvent.click(screen.getByText("every 4 hours"));
    fireEvent.click(screen.getByRole("button", { name: "Cost drivers" }));
    submit();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        template: "cost-drivers",
        schedule: { kind: "interval", intervalHours: 4 },
      }),
    );
  });

  it("blocks Create while the schedule is invalid", () => {
    setup();
    fireEvent.click(screen.getByText("break schedule"));
    expect(
      (screen.getByRole("button", { name: "Create loop" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("shows a taken name under the field, and any other failure beside the buttons", () => {
    const { unmount } = render(
      <LoopForm
        projectId="p"
        isPending={false}
        error={new ApiError(409, LOOP_NAME_TAKEN)}
        onErrorReset={() => {}}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    const message = screen.getByText(LOOP_NAME_TAKEN);
    expect(message.closest("div")?.querySelector("input")).not.toBeNull(); // in the Name section
    unmount();
    render(
      <LoopForm
        projectId="p"
        isPending={false}
        error={new ApiError(400, "schedule is bad")}
        onErrorReset={() => {}}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(screen.getByText("schedule is bad")).toBeTruthy();
  });

  it("clears a save error once the name changes", () => {
    const onErrorReset = vi.fn();
    const { rerender } = render(
      <LoopForm
        projectId="p"
        isPending={false}
        error={new ApiError(409, LOOP_NAME_TAKEN)}
        onErrorReset={onErrorReset}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Coding agents 2" } });
    expect(onErrorReset).toHaveBeenCalledTimes(1);
    rerender(
      <LoopForm
        projectId="p"
        isPending={false}
        error={null}
        onErrorReset={onErrorReset}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(screen.queryByText(LOOP_NAME_TAKEN)).toBeNull();
    // Without an error to clear, typing resets nothing.
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Coding agents 3" } });
    expect(onErrorReset).toHaveBeenCalledTimes(1);
  });

  it("does not blame the name for the loop limit, which is also a 409", () => {
    render(
      <LoopForm
        projectId="p"
        isPending={false}
        error={new ApiError(409, "A project can have at most 5 loops")}
        onErrorReset={() => {}}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    const message = screen.getByText("A project can have at most 5 loops");
    expect(message.closest("div")?.querySelector("input")).toBeNull(); // not inside the Name section
  });
});

describe("root cause analysis", () => {
  it("starts a new Loop on Manual and sends it", () => {
    const onSubmit = setup();
    expect(rcaMode().value).toBe("manual");
    expect(rcaMode().disabled).toBe(false);
    expect(screen.getByText("Run the agent from a signal when you need it.")).toBeTruthy();
    submit();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ enableRca: false });
  });

  it("sends Automatic when chosen", () => {
    const onSubmit = setup();
    fireEvent.change(rcaMode(), { target: { value: "automatic" } });
    expect(screen.getByText("Run the agent when a signal is created or reopened.")).toBeTruthy();
    submit();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ enableRca: true });
  });

  it("starts an edit from the Loop's setting", () => {
    const onSubmit = setup({ loop: loop({ dryRun: false, enableRca: true }) });
    expect(rcaMode().value).toBe("automatic");
    submit();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ enableRca: true });
  });

  it("is disabled while Dry run is on, which writes no findings", () => {
    setup();
    fireEvent.click(screen.getByRole("switch"));
    expect(rcaMode().disabled).toBe(true);
    expect(
      screen.getByText("A dry run writes no findings, so no signals to analyse."),
    ).toBeTruthy();
  });
});

describe("edit", () => {
  it("fills the form from the Loop and leaves the model fields out when the picker was not touched", () => {
    const onSubmit = setup({ loop: loop() });
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Release regressions");
    expect((screen.getByLabelText("Instructions") as HTMLTextAreaElement).value).toBe(
      "compare releases",
    );
    expect(JSON.parse(screen.getByTestId("draft").textContent!)).toMatchObject({
      kind: "weekly",
      weekday: 2,
      hour: 7,
      timezone: "UTC",
    });
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    submit();
    const values = onSubmit.mock.calls[0][0];
    expect(values).toMatchObject({ name: "Release regressions", template: null, dryRun: true });
    expect(values).not.toHaveProperty("model");
    expect(values).not.toHaveProperty("source");
  });

  it("hands the section the scheduled run while an active Loop's schedule is left alone", () => {
    const active = loop({
      status: "active",
      schedule: { kind: "interval", intervalHours: 6 },
      nextRunAt: "2026-11-11T14:00:00.000Z",
    });
    setup({ loop: active });
    expect(screen.getByTestId("scheduled").textContent).toBe("2026-11-11T14:00:00.000Z");
    // A changed schedule is counted from the save, so the stored run no longer applies.
    fireEvent.click(screen.getByRole("button", { name: "every 4 hours" }));
    expect(screen.getByTestId("scheduled").textContent).toBe("");
  });

  it("counts a paused Loop's next run from its resume, not the stored one", () => {
    setup({
      loop: loop({
        status: "paused",
        schedule: { kind: "interval", intervalHours: 6 },
        nextRunAt: "2026-11-11T14:00:00.000Z",
      }),
    });
    expect(screen.getByTestId("scheduled").textContent).toBe("");
  });

  it("starts a templated Loop saved with no instructions from its template's prompt", () => {
    const onSubmit = setup({ loop: loop({ template: "coding-agents", instructions: "" }) });
    expect((screen.getByLabelText("Instructions") as HTMLTextAreaElement).value).toContain(
      "first thing that went wrong",
    );
    submit();
    expect(onSubmit.mock.calls[0][0].instructions).toContain("first thing that went wrong");
  });

  it("will not save an edit that blanks the instructions", () => {
    const onSubmit = setup({ loop: loop({ template: "coding-agents" }) });
    fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "" } });
    const save = screen.getByRole("button", { name: "Save loop" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.getByText(LOOP_INSTRUCTIONS_REQUIRED)).toBeTruthy();
    submit();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("shows the Loop's own stored model rather than the project's", () => {
    setup({ loop: loop({ model: "gpt-5.4", provider: "My OpenAI", source: "byok" }) });
    expect(JSON.parse(screen.getByTestId("picked").textContent!)).toMatchObject({
      model: "gpt-5.4",
      source: "byok",
    });
    expect(screen.getByTestId("default-model").textContent).toBe("");
  });

  it("shows what an unpinned Loop runs on in a project with no Agent model, and sends no model untouched", () => {
    mocks.project = { workspace_id: "ws-1", rca_model: null, rca_provider: null, rca_source: null };
    const onSubmit = setup({ loop: loop() });
    expect(screen.getByTestId("default-model").textContent).toBe(GPT55.model);
    expect(screen.getByText(/Follows the project's Agent model/)).toBeTruthy();
    submit();
    const values = onSubmit.mock.calls[0][0];
    expect(values).not.toHaveProperty("model");
    expect(values).not.toHaveProperty("provider");
    expect(values).not.toHaveProperty("source");
  });

  it("sends no model for an untouched edit the picker backfilled a legacy provider on", () => {
    const onSubmit = setup({ loop: loop({ model: "gpt-5.4", provider: null, source: "system" }) });
    expect(JSON.parse(screen.getByTestId("picked").textContent!)).toMatchObject({
      model: "gpt-5.4",
      provider: "Backfilled",
    });
    // A loop with a model of its own has no hint: the picker shows the model.
    expect(screen.queryByText(/Pick another/)).toBeNull();
    submit();
    const values = onSubmit.mock.calls[0][0];
    expect(values).not.toHaveProperty("model");
    expect(values).not.toHaveProperty("provider");
    expect(values).not.toHaveProperty("source");
  });

  it("sends a model picked on an edit", () => {
    const onSubmit = setup({ loop: loop() });
    fireEvent.click(screen.getByText("pick byok"));
    expect(screen.queryByText("This loop runs on the model picked here.")).toBeNull();
    submit();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gpt-5.4", provider: "My OpenAI", source: "byok" }),
    );
  });

  it("offers no template picker, and keeps the stored lookback and instructions", () => {
    const onSubmit = setup({ loop: loop({ template: "coding-agents", instructions: "mine" }) });
    expect(screen.queryByRole("button", { name: "Cost drivers" })).toBeNull();
    expect(screen.queryByText("Template", { selector: "span" })).toBeNull();
    submit();
    const values = onSubmit.mock.calls[0][0];
    expect(values).toMatchObject({
      template: "coding-agents",
      instructions: "mine",
      lookbackHours: 36,
    });
  });

  it("labels the save button for an edit", () => {
    setup({ loop: loop() });
    expect(screen.getByRole("button", { name: "Save loop" })).toBeTruthy();
  });

  it("puts the sections in the detector form's order, then the actions", () => {
    setup({ loop: loop() });
    const labels = ["Name", "Model", "Instructions", "Findings"].map((l) =>
      screen.getByText(l, { selector: "span" }),
    );
    const save = screen.getByRole("button", { name: "Save loop" });
    const order = [...labels, save];
    for (let i = 1; i < order.length; i++) {
      expect(
        order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });
});

describe("loopModelDefaults", () => {
  const response = (systemIds: string[]) =>
    ({
      systemModels: [
        {
          provider: "OpenAI",
          adapter: "openai",
          models: systemIds.map((id) => ({ id, label: id })),
        },
      ],
      byokProviders: [],
    }) as unknown as LLMModelsResponse;

  it("starts on the detector default when the workspace offers it", () => {
    expect(loopModelDefaults(response(["gpt-5.5", "gpt-6-luna"])).loopDefault).toEqual(LUNA);
  });

  it("starts on nothing (the project's Agent model) when it does not", () => {
    const d = loopModelDefaults(response(["gpt-5.5"]));
    expect(d.loopDefault).toBeNull();
    expect(d.agentDefault).toMatchObject({ model: "gpt-5.5" });
    expect(loopModelDefaults(undefined)).toEqual({ loopDefault: null, agentDefault: null });
  });
});

describe("lookback", () => {
  const LOOKBACK_RULE = "Lookback must be a whole number of hours from 1 to 720";
  const field = () => screen.getByLabelText("Lookback hours") as HTMLInputElement;
  const type = (value: string) => fireEvent.change(field(), { target: { value } });

  it("starts a new loop on 30 days and says what it reads", () => {
    setup();
    expect(field().value).toBe("720");
    expect(screen.getByText("How far back each run looks for traces, up to 30 days.")).toBeTruthy();
  });

  it("sends the hours typed", () => {
    const onSubmit = setup();
    type("36");
    submit();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ lookbackHours: 36 });
  });

  it.each(["0", "721", "1.5"])("refuses %s in the route's words and blocks Save", (value) => {
    const onSubmit = setup({ loop: loop() });
    type(value);
    expect(screen.getByText(LOOKBACK_RULE).className).toContain("text-destructive");
    const save = screen.getByRole("button", { name: "Save loop" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    submit();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps a typed lookback when the template changes", () => {
    const onSubmit = setup();
    type("48");
    for (const name of ["Cost drivers", "Custom", "Coding agents"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(field().value).toBe("48");
    }
    submit();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      template: "coding-agents",
      lookbackHours: 48,
    });
  });

  it("sends the 30-day default for a Custom loop", () => {
    const onSubmit = setup();
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Timeouts" } });
    fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "Find timeouts" } });
    submit();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ template: null, lookbackHours: 720 });
  });

  it("starts an edit from the stored lookback and saves a change", () => {
    const onSubmit = setup({ loop: loop({ lookbackHours: 24 }) });
    expect(field().value).toBe("24");
    type("72");
    submit();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ lookbackHours: 72 });
  });

  it("points the field at its error", () => {
    setup();
    type("721");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    const id = field().getAttribute("aria-describedby");
    expect(document.getElementById(id!)?.textContent).toBe(LOOKBACK_RULE);
  });
});
