import { describe, expect, it } from "vitest";
import {
  detectorToFormValues,
  buildDetectorPatch,
  mergeDetectorIntoForm,
  parseRuleConfigText,
  type DetectorFormValues,
} from "./index";
import type { Detector } from "../hooks/use-detectors";

const baseDetector: Detector = {
  id: "det-1",
  projectId: "proj-1",
  name: "Latency spikes",
  template: "custom",
  type: "llm",
  prompt: "Find slow spans",
  ruleConfig: null,
  outputSchema: [],
  sampleRate: 50,
  enableRca: true,
  enableSignals: true,
  detectionModel: "model-a",
  detectionProvider: "provider-a",
  detectionSource: "system",
  createTime: "2026-06-01T00:00:00Z",
  updateTime: "2026-06-01T00:00:00Z",
  trigger: { conditions: [{ field: "duration", op: "gt", value: 1000 }] },
};

const baseForm: DetectorFormValues = detectorToFormValues(baseDetector);

describe("detectorToFormValues", () => {
  it("maps detector fields onto form values", () => {
    expect(baseForm).toEqual({
      name: "Latency spikes",
      prompt: "Find slow spans",
      ruleConfigText: "",
      sampleRate: 50,
      enableRca: true,
      enableSignals: true,
      detectionModel: "model-a",
      detectionProvider: "provider-a",
      detectionSource: "system",
      conditions: [{ field: "duration", op: "gt", value: 1000 }],
    });
  });

  it("defaults null model/provider/source and missing trigger", () => {
    const values = detectorToFormValues({
      ...baseDetector,
      detectionModel: null,
      detectionProvider: null,
      detectionSource: null,
      trigger: null,
    });
    expect(values.detectionModel).toBe("");
    expect(values.detectionProvider).toBe("");
    expect(values.detectionSource).toBe("system");
    expect(values.conditions).toEqual([]);
  });
});

describe("buildDetectorPatch", () => {
  it("returns an empty patch when nothing changed", () => {
    expect(buildDetectorPatch(baseForm, { ...baseForm })).toEqual({});
  });

  it("includes only the toggled field", () => {
    const patch = buildDetectorPatch(baseForm, { ...baseForm, enableRca: false });
    expect(patch).toEqual({ enableRca: false });
    expect(buildDetectorPatch(baseForm, { ...baseForm, enableSignals: false })).toEqual({
      enableSignals: false,
    });
  });

  it("includes only the edited prompt, leaving enableRca untouched", () => {
    const patch = buildDetectorPatch(baseForm, { ...baseForm, prompt: "New prompt" });
    expect(patch).toEqual({ prompt: "New prompt" });
  });

  it("omits a model cleared to empty (omission means leave unchanged)", () => {
    const patch = buildDetectorPatch(baseForm, { ...baseForm, detectionModel: "" });
    expect(patch).toEqual({});
  });

  it("includes a changed detection model, provider, and source", () => {
    const patch = buildDetectorPatch(baseForm, {
      ...baseForm,
      detectionModel: "model-b",
      detectionProvider: "provider-b",
      detectionSource: "byok",
    });
    expect(patch).toEqual({
      detectionModel: "model-b",
      detectionProvider: "provider-b",
      detectionSource: "byok",
    });
  });

  it("omits triggerConditions for a name-only edit that rebuilt the conditions array", () => {
    // The editor hands back a fresh array every render, so a save that only
    // renamed the detector must still leave its filter rows out of the patch.
    const patch = buildDetectorPatch(baseForm, {
      ...baseForm,
      name: "Renamed",
      conditions: baseForm.conditions.map((c) => ({ ...c })),
    });
    expect(patch).toEqual({ name: "Renamed" });
  });

  it("sends changed trigger conditions as triggerConditions", () => {
    const conditions = [{ field: "status", op: "eq", value: "error" }];
    const patch = buildDetectorPatch(baseForm, { ...baseForm, conditions });
    expect(patch).toEqual({ triggerConditions: conditions });
  });

  it("disables the detector when the sample rate drops to 0%", () => {
    const patch = buildDetectorPatch(baseForm, { ...baseForm, sampleRate: 0 });
    expect(patch).toEqual({ sampleRate: 0, enabled: false });
  });

  it("enables the detector when the sample rate is positive", () => {
    const patch = buildDetectorPatch(baseForm, { ...baseForm, sampleRate: 10 });
    expect(patch).toEqual({ sampleRate: 10, enabled: true });
  });
});

describe("mergeDetectorIntoForm", () => {
  const next: DetectorFormValues = { ...baseForm, enableRca: false, name: "Renamed" };

  it("takes all server values when the form is untouched", () => {
    expect(mergeDetectorIntoForm(baseForm, next, { ...baseForm })).toEqual(next);
  });

  it("takes the server's signals switch unless the user changed it", () => {
    const remote = { ...baseForm, enableSignals: false };
    expect(mergeDetectorIntoForm(baseForm, remote, baseForm).enableSignals).toBe(false);
    const edited = { ...baseForm, enableSignals: false };
    expect(mergeDetectorIntoForm(baseForm, baseForm, edited).enableSignals).toBe(false);
  });

  it("keeps the user's prompt edit while applying the server's toggle", () => {
    const form = { ...baseForm, prompt: "user draft" };
    const merged = mergeDetectorIntoForm(baseForm, next, form);
    expect(merged.prompt).toBe("user draft");
    expect(merged.enableRca).toBe(false);
    expect(merged.name).toBe("Renamed");
  });

  it("keeps the user's edited conditions while applying server values elsewhere", () => {
    const userConditions = [{ field: "status", op: "eq", value: "error" }];
    const form = { ...baseForm, conditions: userConditions };
    const merged = mergeDetectorIntoForm(baseForm, next, form);
    expect(merged.conditions).toEqual(userConditions);
    expect(merged.enableRca).toBe(false);
  });

  it("takes the server's conditions when the form left them untouched", () => {
    const serverConditions = [{ field: "latency", op: "gt", value: 5000 }];
    const serverNext = { ...baseForm, conditions: serverConditions };
    const merged = mergeDetectorIntoForm(baseForm, serverNext, { ...baseForm });
    expect(merged.conditions).toEqual(serverConditions);
  });

  it("keeps all three detection fields when the user touched the model selector", () => {
    const form = { ...baseForm, detectionModel: "model-b" };
    const serverNext = {
      ...baseForm,
      detectionModel: "model-c",
      detectionProvider: "provider-c",
      detectionSource: "byok" as const,
    };
    const merged = mergeDetectorIntoForm(baseForm, serverNext, form);
    expect(merged.detectionModel).toBe("model-b");
    expect(merged.detectionProvider).toBe("provider-a");
    expect(merged.detectionSource).toBe("system");
  });
});

describe("rule detector form values", () => {
  const RULE = {
    match: "any" as const,
    conditions: [{ field: "output", op: "is_empty" as const }],
  };
  const ruleDetector: Detector = {
    ...baseDetector,
    template: "missing_data",
    type: "rule",
    prompt: "",
    ruleConfig: RULE,
    detectionModel: null,
    detectionProvider: null,
    detectionSource: null,
  };
  const loaded = detectorToFormValues(ruleDetector);

  it("shows the rule as indented JSON", () => {
    expect(loaded.ruleConfigText).toBe(JSON.stringify(RULE, null, 2));
  });

  it("does not send a rule that only changed in layout", () => {
    const form = { ...loaded, ruleConfigText: JSON.stringify(RULE) };
    expect(buildDetectorPatch(loaded, form)).toEqual({});
  });

  it("sends an edited rule parsed", () => {
    const next = { ...RULE, match: "all" as const };
    const form = { ...loaded, ruleConfigText: JSON.stringify(next, null, 2) };
    expect(buildDetectorPatch(loaded, form)).toEqual({ ruleConfig: next });
  });

  it("sends nothing for a rule that does not parse or validate", () => {
    expect(buildDetectorPatch(loaded, { ...loaded, ruleConfigText: "{" })).toEqual({});
    expect(buildDetectorPatch(loaded, { ...loaded, ruleConfigText: '{"conditions": []}' })).toEqual(
      {},
    );
  });

  it("explains why rule text is unusable", () => {
    expect(parseRuleConfigText("{")).toEqual({ ok: false, error: "Rule must be valid JSON" });
    expect(parseRuleConfigText('{"conditions": []}')).toEqual({
      ok: false,
      error: "ruleConfig.conditions must be a non-empty array",
    });
    expect(parseRuleConfigText(JSON.stringify(RULE))).toEqual({ ok: true, value: RULE });
  });

  it("keeps an in-progress rule edit when the server copy refreshes", () => {
    const edited = { ...loaded, ruleConfigText: '{"conditions": [' };
    const next = { ...loaded, name: "Renamed" };
    expect(mergeDetectorIntoForm(loaded, next, edited)).toMatchObject({
      name: "Renamed",
      ruleConfigText: '{"conditions": [',
    });
  });
});
