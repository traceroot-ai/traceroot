"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { X, Copy, Check, ArrowUp, ArrowDown } from "lucide-react";
import { DOMAIN_ICONS } from "@/components/icons/domain-icons";
import { useDetector, useUpdateDetector } from "../hooks/use-detectors";
import { DETECTOR_SYSTEM_DEFAULT_MODEL_ID } from "@traceroot/core/llm-providers";
import { DEFAULT_DETECTOR_SAMPLE_RATE } from "../templates";
import { useProject } from "@/features/projects/hooks";
import { TriggerEditor } from "./trigger-editor";
import type { TriggerCondition } from "./trigger-editor";
import { normalizeTriggerConditions, validateTriggerConditions } from "../trigger-fields";
import { SignalsCard } from "./signals-card";
import {
  detectorToFormValues,
  buildDetectorPatch,
  mergeDetectorIntoForm,
  type DetectorFormValues,
} from "../utils";
import {
  ModelSelector,
  type ModelSelection,
} from "@/features/ai-assistant/components/model-selector";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Input } from "@/components/ui/input";

interface DetectorPanelProps {
  detectorId: string;
  projectId: string;
  workspaceId?: string;
  onClose: () => void;
  onNavigate?: (direction: "up" | "down") => void;
  canNavigateUp?: boolean;
  canNavigateDown?: boolean;
}

export function DetectorPanel({
  detectorId,
  projectId,
  workspaceId,
  onClose,
  onNavigate,
  canNavigateUp,
  canNavigateDown,
}: DetectorPanelProps) {
  const { data: detector } = useDetector(projectId, detectorId);
  const { data: project } = useProject(projectId);

  const [editName, setEditName] = useState("");
  const [editPrompt, setEditPrompt] = useState("");
  const [editSampleRate, setEditSampleRate] = useState(DEFAULT_DETECTOR_SAMPLE_RATE);
  const [editModelSelection, setEditModelSelection] = useState<ModelSelection>({
    model: "",
    provider: "",
    source: "system",
    adapter: "",
  });
  const [editConditions, setEditConditions] = useState<TriggerCondition[]>([]);
  const [editEnableRca, setEditEnableRca] = useState(true);
  const [editEnableSignals, setEditEnableSignals] = useState(true);

  const emptyForm: DetectorFormValues = {
    name: "",
    prompt: "",
    sampleRate: DEFAULT_DETECTOR_SAMPLE_RATE,
    enableRca: true,
    enableSignals: true,
    detectionModel: "",
    detectionProvider: "",
    detectionSource: "system",
    conditions: [],
  };

  const readForm = (): DetectorFormValues => ({
    name: editName,
    prompt: editPrompt,
    sampleRate: editSampleRate,
    enableRca: editEnableRca,
    enableSignals: editEnableSignals,
    detectionModel: editModelSelection.model,
    detectionProvider: editModelSelection.provider,
    detectionSource: editModelSelection.source === "byok" ? "byok" : "system",
    conditions: normalizeTriggerConditions(editConditions) as DetectorFormValues["conditions"],
  });

  const applyForm = (values: DetectorFormValues) => {
    setEditName(values.name);
    setEditPrompt(values.prompt);
    setEditSampleRate(values.sampleRate);
    setEditEnableRca(values.enableRca);
    setEditEnableSignals(values.enableSignals);
    setEditModelSelection({
      model: values.detectionModel,
      provider: values.detectionProvider,
      source: values.detectionSource,
      adapter: "",
    });
    setEditConditions(values.conditions as TriggerCondition[]);
  };

  // Snapshot of the server state the form was last populated from, tagged
  // with the detector id it belongs to. Save diffs against it so only
  // user-changed fields are PATCHed, and refetches merge against it so
  // untouched fields update live (e.g. another tab toggling RCA) without
  // clobbering in-progress edits.
  const loadedRef = useRef<{ id: string; values: DetectorFormValues } | null>(null);

  // When the loaded detector matches the requested id, populate or merge.
  // Otherwise clear: the panel's Next/Prev arrow can change `detectorId`
  // before `useDetector` resolves the new fetch, and without this clear the
  // form would briefly hold the previous detector's values — a Save during
  // that gap would write them to the new detector.
  useEffect(() => {
    if (detector && detector.id === detectorId) {
      const next = detectorToFormValues(detector);
      const previous = loadedRef.current;
      if (previous && previous.id === detector.id) {
        // Skip when the payload is unchanged. This also covers StrictMode's
        // dev double-invoke: the re-run sees identical data while the form
        // state from the first run hasn't committed yet, and merging then
        // would read empty initial values and blank the form.
        if (JSON.stringify(next) !== JSON.stringify(previous.values)) {
          applyForm(mergeDetectorIntoForm(previous.values, next, readForm()));
          loadedRef.current = { id: detector.id, values: next };
        }
      } else {
        // First load, or navigation to a different detector (possibly served
        // instantly from the query cache): populate fresh. Merging across
        // detectors would leak one detector's edits into another.
        applyForm(next);
        loadedRef.current = { id: detector.id, values: next };
      }
    } else {
      applyForm(emptyForm);
      loadedRef.current = null;
    }
  }, [detectorId, detector]); // eslint-disable-line react-hooks/exhaustive-deps

  const [copied, setCopied] = useState(false);
  const copyId = useCallback(() => {
    void navigator.clipboard.writeText(detectorId);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [detectorId]);

  const updateMutation = useUpdateDetector(projectId, detectorId);

  // Block Save while a filter row is incomplete (missing value or metadata
  // key) — the write path rejects such payloads, and the fetch layer would
  // surface only a generic failure. Scoped to a save that actually writes the
  // conditions: a detector stored before this registry existed can hold a row
  // the registry now rejects, and that must not lock its name or prompt.
  const loadedValues = loadedRef.current?.values;
  const savesConditions =
    !!loadedValues && buildDetectorPatch(loadedValues, readForm()).triggerConditions !== undefined;
  const conditionsError = savesConditions
    ? validateTriggerConditions(normalizeTriggerConditions(editConditions))
    : null;

  const handleSave = () => {
    // Guard against saving while the new detector's data is still loading.
    // Edit state would be the previous detector's, but the mutation targets
    // the current detectorId; without this guard, stale values would
    // overwrite the new detector. The Save button is also disabled for the
    // detector check — this is defense-in-depth. The snapshot check below
    // handles the one-frame window before the populate effect has run.
    if (!detector || detector.id !== detectorId) return;
    const loaded = loadedRef.current;
    if (!loaded || loaded.id !== detectorId) return;
    const patch = buildDetectorPatch(loaded.values, readForm());
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    updateMutation.mutate(patch, { onSuccess: () => onClose() });
  };

  return (
    <div className="animate-slide-in-right fixed bottom-0 right-0 top-0 z-50 flex w-[70%] flex-col border-l border-border bg-background shadow-[0_4px_12px_rgba(11,16,21,0.08)]">
      {/* Header — same style as trace viewer */}
      <div className="flex h-10 flex-shrink-0 items-center justify-between border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <DOMAIN_ICONS.detector className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="text-[13px] font-medium">Detector</span>
          <span className="truncate text-[13px] text-muted-foreground">
            {detector?.name ?? detectorId}
          </span>
          <TooltipProvider delayDuration={150}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={copyId}
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[12px] text-muted-foreground/60 transition-colors hover:bg-muted hover:text-muted-foreground"
                  aria-label="Copy detector ID"
                >
                  {detectorId}
                  {copied ? (
                    <Check className="h-3 w-3 text-success" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                </button>
              </TooltipTrigger>
              <TooltipContent>Copy detector ID</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
        <TooltipProvider delayDuration={150}>
          <div className="flex items-center gap-1">
            {onNavigate && (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onNavigate("up")}
                      disabled={!canNavigateUp}
                      className="h-7 w-7 p-0"
                      aria-label="Previous detector"
                    >
                      <ArrowUp className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Previous detector</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onNavigate("down")}
                      disabled={!canNavigateDown}
                      className="h-7 w-7 p-0"
                      aria-label="Next detector"
                    >
                      <ArrowDown className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Next detector</TooltipContent>
                </Tooltip>
              </>
            )}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onClose}
                  className="h-7 w-7 p-0"
                  aria-label="Close detector"
                >
                  <X className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Close detector</TooltipContent>
            </Tooltip>
          </div>
        </TooltipProvider>
      </div>

      {/* Scrollable form body */}
      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">
        {/* Name */}
        <div className="border border-border">
          <div className="flex h-9 items-center border-b border-border px-4">
            <span className="text-[13px] font-medium text-foreground">Name</span>
          </div>
          <div className="p-3">
            <Input
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              className="h-8 text-[13px]"
            />
          </div>
        </div>

        {/* Models */}
        <div className="border border-border">
          <div className="flex h-9 items-center border-b border-border px-4">
            <span className="text-[13px] font-medium text-foreground">Model</span>
          </div>
          {/* Detector Model — per-detector, editable */}
          <div className="p-3">
            <ModelSelector
              value={editModelSelection}
              onChange={setEditModelSelection}
              workspaceId={workspaceId}
              defaultModelId={DETECTOR_SYSTEM_DEFAULT_MODEL_ID}
              allowDecisionModels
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
          <div className="p-3">
            <textarea
              value={editPrompt}
              onChange={(e) => setEditPrompt(e.target.value)}
              rows={10}
              className="resize-vertical w-full border border-input bg-background px-3 py-2 font-mono text-[12px] leading-relaxed focus:outline-none focus:ring-1 focus:ring-ring"
            />
          </div>
        </div>

        {/* Filter */}
        <div className="border border-border">
          <TriggerEditor
            conditions={editConditions}
            projectId={projectId}
            onChange={setEditConditions}
            asCard
          />
        </div>

        {/* Sampling */}
        <div className="border border-border">
          <div className="flex h-9 items-center border-b border-border px-4">
            <span className="text-[13px] font-medium text-foreground">Sampling</span>
          </div>
          <div className="flex items-center gap-3 p-3">
            <input
              type="range"
              min={0}
              max={100}
              value={editSampleRate}
              onChange={(e) => setEditSampleRate(Number(e.target.value))}
              className="flex-1 cursor-pointer accent-brand"
            />
            <span className="w-12 shrink-0 text-right text-[13px] tabular-nums text-muted-foreground">
              {editSampleRate}%
            </span>
          </div>
        </div>

        <SignalsCard
          idPrefix="edit-detector"
          enableSignals={editEnableSignals}
          onEnableSignalsChange={setEditEnableSignals}
          enableRca={editEnableRca}
          onEnableRcaChange={setEditEnableRca}
          projectId={projectId}
          rcaModel={project?.rca_model}
          workspaceId={workspaceId}
        />

        {/* Save / Cancel */}
        <div className="flex items-center justify-end gap-2 pt-1">
          {conditionsError && (
            <span className="text-[12px] text-destructive">{conditionsError}</span>
          )}
          <Button variant="outline" size="sm" onClick={onClose} className="h-7 text-[12px]">
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleSave}
            disabled={
              updateMutation.isPending ||
              !detector ||
              detector.id !== detectorId ||
              conditionsError !== null
            }
            className="h-7 text-[12px]"
          >
            {updateMutation.isPending ? "Saving..." : "Save"}
          </Button>
        </div>
      </div>
    </div>
  );
}
