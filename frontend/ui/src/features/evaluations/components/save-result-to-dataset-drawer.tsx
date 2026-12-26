"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Database } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectEmpty,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerBody,
  DrawerFooter,
  DrawerTitle,
  DrawerDescription,
} from "@/components/ui/drawer";
import { useToast } from "@/components/ui/toast";
import { EditableValueBlock, seedFormat } from "@/features/offline-eval/components";
import { encodeEditedText } from "@/lib/eval/json-value";
import { useDatasets } from "../hooks";

/** Read-only fields never edit, so onChange is a no-op. */
const noop = () => {};

/**
 * Whether a field's text was edited from the value it opened with. A field that shows JSON
 * (an object or array, which it lays out when it opens) compares the way the value is saved,
 * so that layout isn't an edit. Any other field compares its text exactly: a result holds a
 * string as it is, so "123 " and "1.00" can be edits to a string that reads as a number.
 */
function isEdited(recorded: string | null, text: string): boolean {
  const seed = recorded ?? "";
  if (seedFormat(seed, "expanded").kind === "text") return text !== seed;
  return encodeEditedText(recorded, text) !== encodeEditedText(recorded, seed);
}

/** The three result→dataset actions the backend `dataset-case` route accepts. */
export type ResultDatasetAction = "update_existing_case" | "save_new_case" | "duplicate_as_variant";

export interface ResultForDataset {
  id: string;
  input: string;
  expectedOutput: string | null;
  candidateOutput: string | null;
  testCaseId: string;
}

export const ACTION_META: Record<
  ResultDatasetAction,
  { title: string; blurb: string; picksDataset: boolean }
> = {
  update_existing_case: {
    title: "Update source case",
    blurb:
      "Publishes a new immutable version of this run's dataset with this case updated. Runs already recorded keep pointing at the version they used.",
    picksDataset: false,
  },
  save_new_case: {
    title: "Save as a new case",
    blurb:
      "Adds a brand-new case to the chosen dataset. Blocked if it would just recreate this result's own source case — use “Update source case” for that.",
    picksDataset: true,
  },
  duplicate_as_variant: {
    title: "Duplicate as a variant",
    blurb:
      "Adds a new case tagged as a variant of the source case. Always allowed — useful for exploring a tweak without touching the original.",
    picksDataset: true,
  },
};

function newIdempotencyKey(): string {
  try {
    return crypto.randomUUID();
  } catch {
    // A stable-enough fallback for environments without crypto (older jsdom); the
    // server treats the key as opaque, so any per-open unique string is fine.
    return `res-ds-${performance.now()}`;
  }
}

/**
 * Save one evaluation RESULT back into a dataset — update its source case, save a
 * new case, or duplicate it as a variant. The action is chosen upstream (the
 * result's "Add to dataset" menu); this drawer only collects the case fields and
 * POSTs to the `results/[resultId]/dataset-case` route, which publishes a new
 * immutable dataset version.
 *
 * Two invariants are enforced HERE in the UI, matching the backend: a candidate's
 * output never becomes the expected answer unless the reviewer explicitly opts in
 * (the toggle, off by default), and "update" derives its dataset from the result
 * while "save/duplicate" require an explicit target dataset.
 */
export function SaveResultToDatasetDrawer({
  projectId,
  open,
  onOpenChange,
  action,
  result,
  sourceDatasetId,
  sourceDatasetName,
  onCloseAutoFocus,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  action: ResultDatasetAction;
  result: ResultForDataset;
  sourceDatasetId: string;
  sourceDatasetName: string;
  /** Where focus goes once the drawer has closed, when it was opened from a menu rather
   *  than a trigger of its own; `preventDefault` replaces the default. */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const meta = ACTION_META[action];
  const qc = useQueryClient();
  const { toast } = useToast();
  const {
    data: datasetsData,
    isLoading: datasetsLoading,
    isError: datasetsError,
  } = useDatasets(projectId, { limit: 200 });
  const datasets = datasetsData?.data ?? [];

  // A new case starts with no dataset picked: its source dataset refuses it while the
  // source case is still there, which only the server knows.
  const initialTargetId = action === "save_new_case" ? "" : sourceDatasetId;
  const [targetDatasetId, setTargetDatasetId] = React.useState(initialTargetId);
  const [input, setInput] = React.useState(result.input);
  const [expected, setExpected] = React.useState(result.expectedOutput ?? "");
  const [useCandidateAsExpected, setUseCandidateAsExpected] = React.useState(false);
  const [idempotencyKey, setIdempotencyKey] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  // Bumped in the same commit that reseeds Input and Expected, and passed to them as
  // `collapseResetKey`, so a result handed to the open drawer is laid out like the first.
  const [seedGeneration, setSeedGeneration] = React.useState(0);

  // Reseed every field when the drawer (re)opens for a result/action, and mint a
  // fresh idempotency key so a genuinely new save is never deduped against the last.
  React.useEffect(() => {
    if (!open) return;
    setTargetDatasetId(initialTargetId);
    setInput(result.input);
    setExpected(result.expectedOutput ?? "");
    setSeedGeneration((g) => g + 1);
    setUseCandidateAsExpected(false);
    setIdempotencyKey(newIdempotencyKey());
    setError(null);
  }, [open, action, result.id, result.input, result.expectedOutput, initialTargetId]);

  const inputEdited = isEdited(result.input, input);
  const expectedEdited = isEdited(result.expectedOutput, expected);
  // The expected answer to send: as recorded unless edited, where cleared means none. An
  // update leaves an unedited one out, so the case keeps its own.
  const expectedToSend = () => {
    if (expectedEdited) return expected === "" ? null : expected;
    return action === "update_existing_case" ? undefined : result.expectedOutput;
  };

  const save = useMutation({
    mutationFn: async () => {
      const body = {
        action,
        dataset_id: meta.picksDataset ? targetDatasetId : undefined,
        // Left out unless edited: an update then keeps the case's input, which may be newer
        // than this result's, and a new case copies the input this result ran on.
        input: inputEdited ? input : undefined,
        // The candidate output only lands in `expected` through the explicit flag —
        // never by copying the field.
        expected: useCandidateAsExpected ? undefined : expectedToSend(),
        use_candidate_as_expected: useCandidateAsExpected,
        idempotency_key: idempotencyKey,
      };
      const res = await fetch(
        `/api/projects/${projectId}/evaluations/results/${result.id}/dataset-case`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      const payload = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(payload.error || "Could not save to the dataset.");
      return payload;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["datasets"] });
      toast({
        title: action === "update_existing_case" ? "Dataset updated" : "Case added",
        description:
          action === "update_existing_case"
            ? "A new dataset version was published."
            : "The case was added and a new dataset version was published.",
        tone: "success",
      });
      onOpenChange(false);
    },
    onError: (e: unknown) => {
      setError(e instanceof Error ? e.message : "Could not save to the dataset.");
    },
  });

  // Only "update" republishes an existing case, so only it needs a dirty gate; save/duplicate
  // always create a case and are savable as they stand.
  const hasChanges =
    action === "update_existing_case"
      ? inputEdited ||
        (useCandidateAsExpected
          ? result.candidateOutput === null
            ? result.expectedOutput !== null
            : result.expectedOutput === null ||
              isEdited(result.expectedOutput, result.candidateOutput)
          : expectedEdited)
      : true;

  const canSave =
    !save.isPending &&
    (!meta.picksDataset || datasets.some((d) => d.id === targetDatasetId)) &&
    hasChanges;

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent width="w-[560px]" onCloseAutoFocus={onCloseAutoFocus}>
        <DrawerHeader>
          <DrawerTitle className="flex items-center gap-2">
            <Database className="h-4 w-4 text-muted-foreground" aria-hidden />
            {meta.title}
          </DrawerTitle>
          <DrawerDescription className="mt-2">{meta.blurb}</DrawerDescription>
        </DrawerHeader>

        <DrawerBody className="space-y-4">
          {/* Target dataset — fixed for update, chosen for save/duplicate. */}
          <div className="space-y-1.5">
            <div className="text-[12px] font-medium text-muted-foreground">Dataset</div>
            {meta.picksDataset ? (
              <Select
                value={datasets.some((d) => d.id === targetDatasetId) ? targetDatasetId : ""}
                onValueChange={setTargetDatasetId}
              >
                <SelectTrigger className="h-8 text-[13px]">
                  <SelectValue placeholder="Choose a dataset" />
                </SelectTrigger>
                <SelectContent>
                  {datasets.length ? (
                    datasets.map((d) => (
                      <SelectItem key={d.id} value={d.id}>
                        {d.name}
                      </SelectItem>
                    ))
                  ) : (
                    <SelectEmpty>
                      {datasetsLoading
                        ? "Loading datasets…"
                        : datasetsError
                          ? "Couldn't load datasets"
                          : "No datasets found"}
                    </SelectEmpty>
                  )}
                </SelectContent>
              </Select>
            ) : (
              <div className="rounded-md border border-input bg-muted px-2.5 py-1.5 text-[12px]">
                <span className="font-medium">{sourceDatasetName}</span>
                <span className="text-muted-foreground">
                  {" "}
                  · case <span className="font-mono">{result.testCaseId}</span>
                </span>
              </div>
            )}
          </div>

          {/* Input — the stable scenario this case tests. */}
          <EditableValueBlock
            label="Input"
            text={input}
            onChange={setInput}
            ariaLabel="Input"
            boxed
            copyable
            seedJson="expanded"
            minRows={2}
            collapseResetKey={String(seedGeneration)}
          />

          {/* Expected — the reference answer, kept SEPARATE from the candidate output. */}
          <div className="space-y-2 rounded-md border border-border p-2.5">
            <label className="flex items-start justify-between gap-3">
              <span className="min-w-0">
                <span className="text-[12px] font-medium">
                  Use this candidate output as the expected answer
                </span>
                <span className="mt-0.5 block text-[12px] text-muted-foreground">
                  Off by default — a candidate&rsquo;s output never becomes the expected answer
                  unless you say so.
                </span>
              </span>
              <Switch
                checked={useCandidateAsExpected}
                onCheckedChange={setUseCandidateAsExpected}
              />
            </label>

            {/* Both branches are one EditableValueBlock in one place, so the switch hands the
                Expected field's instance back and forth. They share its `collapseResetKey`, or
                switching back would lay out what was typed into the field again. */}
            {useCandidateAsExpected ? (
              <EditableValueBlock
                label="Expected (from candidate output)"
                text={result.candidateOutput ?? "(this result produced no output)"}
                onChange={noop}
                readOnly
                boxed
                copyable
                seedJson="expanded"
                minRows={2}
                collapseResetKey={String(seedGeneration)}
              />
            ) : (
              <EditableValueBlock
                label="Expected answer (optional)"
                text={expected}
                onChange={setExpected}
                ariaLabel="Expected answer"
                boxed
                copyable
                seedJson="expanded"
                minRows={2}
                collapseResetKey={String(seedGeneration)}
              />
            )}
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-md border border-destructive/50 bg-destructive/10 px-2.5 py-1.5 text-[12px] text-destructive"
            >
              {error}
            </div>
          )}
        </DrawerBody>

        <DrawerFooter>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={!canSave} onClick={() => save.mutate()}>
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
