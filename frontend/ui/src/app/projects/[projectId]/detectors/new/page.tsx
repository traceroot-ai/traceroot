"use client";

import { cn } from "@/lib/utils";
import { PageBackHeader } from "@/features/dashboards/components/PageBackHeader";
import { useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ModelSelector,
  type ModelSelection,
} from "@/features/ai-assistant/components/model-selector";
import { DETECTOR_SYSTEM_DEFAULT_MODEL_ID } from "@traceroot/core/llm-providers";
import {
  DEFAULT_DETECTOR_SAMPLE_RATE,
  DETECTOR_TEMPLATES,
  buildTemplateDetectorInput,
  templateType,
} from "@/features/detectors/templates";
import type { DetectorType } from "@traceroot/core/rule-detector";
import { RuleConfigEditor } from "@/features/detectors/components/rule-config-editor";
import { formatRuleConfig, parseRuleConfigText } from "@/features/detectors/utils";
import { useCreateDetector } from "@/features/detectors/hooks/use-detectors";
import type { CreateDetectorInput } from "@/features/detectors/hooks/use-detectors";
import { TriggerEditor } from "@/features/detectors/components/trigger-editor";
import type { TriggerCondition } from "@/features/detectors/components/trigger-editor";
import {
  normalizeTriggerConditions,
  validateTriggerConditions,
} from "@/features/detectors/trigger-fields";
import { SignalsCard } from "@/features/detectors/components/signals-card";
import { useProject } from "@/features/projects/hooks";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { ApiError } from "@/lib/api/client";

/** Where a custom rule starts: the Missing data check, ready to edit. */
const BLANK_RULE = DETECTOR_TEMPLATES.find((t) => t.id === "missing_data")?.ruleConfig;

export default function NewDetectorPage() {
  const params = useParams();
  const router = useRouter();
  const projectId = params.projectId as string;

  const { data: project } = useProject(projectId);
  const createMutation = useCreateDetector(projectId);

  const INITIAL_TEMPLATE = DETECTOR_TEMPLATES[0];

  const [selectedTemplate, setSelectedTemplate] = useState(INITIAL_TEMPLATE.id);
  const [name, setName] = useState(INITIAL_TEMPLATE.label + " detector");
  const [nameEdited, setNameEdited] = useState(false);
  const [prompt, setPrompt] = useState(INITIAL_TEMPLATE.prompt);
  const [ruleConfigText, setRuleConfigText] = useState(
    formatRuleConfig(INITIAL_TEMPLATE.ruleConfig),
  );
  // Blank is the one template that can start either type.
  const [blankType, setBlankType] = useState<DetectorType>("llm");
  const [sampleRate, setSampleRate] = useState(DEFAULT_DETECTOR_SAMPLE_RATE);
  // Seeded from the template's defaultConditions so a user who picks
  // "Failure" and clicks Create gets the trigger filters the template
  // intends, not an unfiltered detector that fires on every trace.
  const [triggerConditions, setTriggerConditions] = useState<TriggerCondition[]>(
    INITIAL_TEMPLATE.defaultConditions as TriggerCondition[],
  );
  const [modelSelection, setModelSelection] = useState<ModelSelection>({
    model: "",
    provider: "",
    source: "system",
    adapter: "",
  });
  // Automatic, as for a detector created through the API or the assistant.
  const [enableRca, setEnableRca] = useState(true);
  const [enableSignals, setEnableSignals] = useState(true);

  const handleTemplateChange = (templateId: string) => {
    const template = DETECTOR_TEMPLATES.find((t) => t.id === templateId);
    if (template) {
      setSelectedTemplate(templateId);
      setPrompt(template.prompt);
      setRuleConfigText(formatRuleConfig(template.ruleConfig ?? BLANK_RULE));
      setTriggerConditions(template.defaultConditions as TriggerCondition[]);
      if (!nameEdited) setName(templateId === "blank" ? "" : template.label + " detector");
    }
  };

  const selectedTemplateDef = DETECTOR_TEMPLATES.find((t) => t.id === selectedTemplate);
  const detectorType: DetectorType =
    selectedTemplate === "blank" ? blankType : templateType(selectedTemplateDef);
  const isRule = detectorType === "rule";
  const parsedRule = parseRuleConfigText(ruleConfigText);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const template = DETECTOR_TEMPLATES.find((t) => t.id === selectedTemplate)!;
    const shared = {
      ...buildTemplateDetectorInput(template),
      name,
      sampleRate,
      enabled: sampleRate > 0,
      enableRca,
      enableSignals,
      triggerConditions: normalizeTriggerConditions(triggerConditions),
    };
    let input: CreateDetectorInput;
    if (isRule) {
      if (!parsedRule.ok) return;
      // No model fields: a rule detector makes no model call.
      const { detectionSource: _source, ...rest } = shared;
      input = { ...rest, type: "rule", prompt: "", ruleConfig: parsedRule.value };
    } else {
      input = {
        ...shared,
        prompt,
        detectionModel: modelSelection.model || undefined,
        detectionProvider: modelSelection.provider || undefined,
        detectionSource: modelSelection.source === "byok" ? "byok" : "system",
      };
    }
    try {
      await createMutation.mutateAsync(input);
      router.push(`/projects/${projectId}/detectors`);
    } catch {
      // Handled by createMutation.isError and displayed under Name input
    }
  };

  const isDuplicateNameError = Boolean(
    createMutation.isError && (createMutation.error as ApiError | null)?.status === 409,
  );

  // Block Create while a filter row is incomplete (missing value or metadata
  // key) — the write path rejects such payloads with a message the fetch
  // layer would flatten into a generic failure.
  const conditionsError = validateTriggerConditions(normalizeTriggerConditions(triggerConditions));

  return (
    <div className="relative flex h-full text-[13px]">
      <ProjectBreadcrumb projectId={projectId} />

      <div className="flex flex-1 flex-col overflow-hidden">
        {/* Page header */}
        <PageBackHeader
          backHref={`/projects/${projectId}/detectors`}
          backLabel="Detectors"
          title="New detector"
        />

        {/* Scrollable form */}
        <div className="flex-1 overflow-y-auto">
          <form
            onSubmit={handleSubmit}
            className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4"
          >
            {/* Template */}
            <div className="border border-border">
              <div className="flex h-9 items-center border-b border-border px-4">
                <span className="text-[13px] font-medium text-foreground">Template</span>
              </div>
              <div className="p-4">
                <div className="flex flex-wrap gap-1.5">
                  {DETECTOR_TEMPLATES.map((t) => (
                    <Button
                      key={t.id}
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => handleTemplateChange(t.id)}
                      className={cn(
                        "h-7 text-[12px]",
                        selectedTemplate === t.id && "border-brand bg-accent text-brand",
                      )}
                    >
                      {t.label}
                    </Button>
                  ))}
                </div>
                <p className="mt-2 min-h-[1rem] text-[12px] text-muted-foreground">
                  {selectedTemplateDef?.description ?? ""}
                </p>
              </div>
            </div>

            {/* Name */}
            <div className="border border-border">
              <div className="flex h-9 items-center border-b border-border px-4">
                <span className="text-[13px] font-medium text-foreground">Name</span>
              </div>
              <div className="p-4">
                <Input
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setNameEdited(true);
                    if (createMutation.isError) {
                      createMutation.reset();
                    }
                  }}
                  placeholder="e.g. error detector"
                  className="h-7 text-[13px]"
                  required
                />
                {isDuplicateNameError && (
                  <p className="mt-1.5 text-[12px] text-destructive">
                    {createMutation.error?.message}
                  </p>
                )}
              </div>
            </div>

            {/* Type: only Blank lets the user choose; other templates fix it. */}
            {selectedTemplate === "blank" && (
              <div className="border border-border">
                <div className="flex h-9 items-center border-b border-border px-4">
                  <span className="text-[13px] font-medium text-foreground">Evaluation</span>
                </div>
                <div className="flex gap-1.5 p-4" role="radiogroup" aria-label="Evaluation">
                  {(
                    [
                      ["llm", "Model judges the trace"],
                      ["rule", "Rule checks the spans"],
                    ] as const
                  ).map(([value, label]) => (
                    <Button
                      key={value}
                      type="button"
                      size="sm"
                      variant="outline"
                      role="radio"
                      aria-checked={blankType === value}
                      onClick={() => setBlankType(value)}
                      className={cn(
                        "h-7 text-[12px]",
                        blankType === value && "border-brand bg-accent text-brand",
                      )}
                    >
                      {label}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {isRule ? (
              <RuleConfigEditor
                id="rule-config"
                value={ruleConfigText}
                onChange={setRuleConfigText}
              />
            ) : (
              <>
                {/* Model */}
                <div className="border border-border">
                  <div className="flex h-9 items-center border-b border-border px-4">
                    <span className="text-[13px] font-medium text-foreground">Model</span>
                  </div>
                  {/* Detector Model — per-detector, editable */}
                  <div className="p-4">
                    <ModelSelector
                      value={modelSelection}
                      onChange={setModelSelection}
                      workspaceId={project?.workspace_id}
                      defaultModelId={DETECTOR_SYSTEM_DEFAULT_MODEL_ID}
                      allowDecisionModels
                      field
                    />
                    <p className="mt-1 text-[12px] text-muted-foreground">
                      Used to evaluate each trace for this detector.
                    </p>
                  </div>
                </div>

                {/* Prompt */}
                <div className="border border-border">
                  <div className="flex h-9 items-center border-b border-border px-4">
                    <span className="text-[13px] font-medium text-foreground">Prompt</span>
                  </div>
                  <div className="p-4">
                    <textarea
                      value={prompt}
                      onChange={(e) => setPrompt(e.target.value)}
                      rows={10}
                      placeholder="Describe what to detect..."
                      className="resize-vertical w-full border border-input bg-background px-3 py-2 font-mono text-[12px] leading-relaxed placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                      required
                    />
                  </div>
                </div>
              </>
            )}

            {/* Filter */}
            <div className="border border-border">
              <TriggerEditor
                conditions={triggerConditions}
                projectId={projectId}
                onChange={setTriggerConditions}
                asCard
              />
            </div>

            {/* Sampling */}
            <div className="border border-border">
              <div className="flex h-9 items-center border-b border-border px-4">
                <span className="text-[13px] font-medium text-foreground">Sampling</span>
              </div>
              <div className="flex items-center gap-3 p-4">
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={sampleRate}
                  onChange={(e) => setSampleRate(Number(e.target.value))}
                  className="flex-1 cursor-pointer accent-brand"
                />
                <span className="w-12 shrink-0 text-right text-[13px] tabular-nums text-muted-foreground">
                  {sampleRate}%
                </span>
              </div>
            </div>

            <SignalsCard
              idPrefix="new-detector"
              enableSignals={enableSignals}
              onEnableSignalsChange={setEnableSignals}
              enableRca={enableRca}
              onEnableRcaChange={setEnableRca}
              projectId={projectId}
              rcaModel={project?.rca_model}
              workspaceId={project?.workspace_id}
            />

            {/* Footer */}
            <div className="flex items-center justify-end gap-2 pt-1">
              {createMutation.isError && !isDuplicateNameError && (
                <span className="mr-auto text-[12px] text-destructive">
                  {createMutation.error?.message}
                </span>
              )}
              {conditionsError && (
                <span className="text-[12px] text-destructive">{conditionsError}</span>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => router.push(`/projects/${projectId}/detectors`)}
                className="h-7 text-[12px]"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                className="h-7 text-[12px]"
                disabled={
                  createMutation.isPending ||
                  !name.trim() ||
                  (isRule ? !parsedRule.ok : !prompt.trim()) ||
                  conditionsError !== null
                }
              >
                {createMutation.isPending ? "Creating..." : "Create detector"}
              </Button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
