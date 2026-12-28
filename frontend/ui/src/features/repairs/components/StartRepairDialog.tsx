"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { PrepareRepairAttemptRequest } from "@traceroot/core/repair-attempts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { repairApi, repairAttemptHref, RepairRequestError, type RepairPrepareAnswer } from "../api";
import { useStartRepair } from "../hooks";
import {
  prepareRequestFromForm,
  startFormFromSeed,
  type RepairSeed,
  type RepairSource,
  type StartForm,
  type StartFormErrors,
} from "../start-form";
import { reasonWording, startErrorWording } from "../wording";
import { RiskNotice } from "./RiskNotice";

type Ready = Extract<RepairPrepareAnswer, { status: "ready" }>;
type Step =
  | { kind: "form" }
  | { kind: "checking" }
  | { kind: "blocked"; text: string }
  /** `key` makes a retried start the same start; a new check gets a new one. */
  | { kind: "review"; ready: Ready; request: PrepareRepairAttemptRequest; key: string };

const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? `start-${crypto.randomUUID()}`
    : `start-${Date.now()}-${Math.random().toString(36).slice(2)}`;

const short = (sha: string) => sha.slice(0, 12);

function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1 text-[13px]">
      <span className="font-medium">{label}</span>
      {children}
      {hint && !error && <span className="text-[12px] text-muted-foreground">{hint}</span>}
      {error && <span className="text-[12px] text-danger">{error}</span>}
    </label>
  );
}

const TEXTAREA =
  "min-h-[88px] w-full rounded-[2px] border border-border bg-background px-2 py-1.5 font-mono text-[12px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function Pins({ ready }: { ready: Ready }) {
  const { repository, recipe, reviewedBaseline } = ready;
  const row = (label: string, value: React.ReactNode) => (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{value}</dd>
    </>
  );
  const mono = (text: string) => <span className="font-mono text-[12px]">{text}</span>;
  return (
    <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px]">
      {row(
        "Repository",
        <>
          {repository.owner}/{repository.name} at {repository.baseRef}, commit{" "}
          {mono(short(repository.baseSha))}
        </>,
      )}
      {row(
        "Recipe",
        <>
          {mono(recipe.configPath)}, harness version {recipe.harness.version}
        </>,
      )}
      {row("Adapter", mono(recipe.entry))}
      {row("Source roots", mono(recipe.sourceRoots.join(", ")))}
      {row("Healthy cases", mono(recipe.healthyDataset.path))}
      {row(
        "Gate job",
        <>
          {recipe.workflow.jobName} in {mono(recipe.workflow.path)}
        </>,
      )}
      {row(
        "Reviewed baseline",
        <>
          {mono(reviewedBaseline.runPath)} and {mono(reviewedBaseline.casesPath)}, last changed in
          commit {mono(short(reviewedBaseline.lastChangedCommit))}
        </>,
      )}
    </dl>
  );
}

/**
 * Start a repair from one finding: name the repository and the failing case,
 * check the start (nothing is created), review what it pinned and confirm the
 * reviewed baseline, then start. The page for the new attempt opens next.
 */
export function StartRepairDialog({
  open,
  onOpenChange,
  projectId,
  source,
  seed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  source: RepairSource;
  seed?: RepairSeed;
}) {
  const router = useRouter();
  const [form, setForm] = useState<StartForm>(() => startFormFromSeed(source, seed));
  const [errors, setErrors] = useState<StartFormErrors>({});
  const [step, setStep] = useState<Step>({ kind: "form" });
  const [confirmed, setConfirmed] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const start = useStartRepair(projectId);

  const set = (key: keyof StartForm) => (value: string) => {
    setForm((f) => ({ ...f, [key]: value }));
    // An edit after a check means the check no longer describes the form.
    if (step.kind !== "form") setStep({ kind: "form" });
    setConfirmed(false);
  };

  async function check() {
    setFailure(null);
    const parsed = prepareRequestFromForm(source, form);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      return;
    }
    setErrors({});
    setStep({ kind: "checking" });
    setConfirmed(false);
    try {
      const answer = await repairApi.prepare(projectId, parsed.request);
      if (answer.status === "blocked") {
        setStep({ kind: "blocked", text: reasonWording(answer.reason, answer.detail) });
      } else {
        setStep({ kind: "review", ready: answer, request: parsed.request, key: newKey() });
      }
    } catch (error) {
      setStep({ kind: "form" });
      setFailure(
        error instanceof RepairRequestError
          ? startErrorWording(error).text
          : "The start could not be checked. Try again.",
      );
    }
  }

  function begin() {
    if (step.kind !== "review" || !confirmed) return;
    setFailure(null);
    start.mutate(
      {
        ...step.request,
        idempotencyKey: step.key,
        sessionId: null,
        confirm: step.ready.confirm,
      },
      {
        onSuccess: ({ attempt }) => {
          onOpenChange(false);
          router.push(repairAttemptHref(projectId, attempt.attemptId));
        },
        onError: (error) => {
          if (!(error instanceof RepairRequestError)) {
            setFailure("The repair could not be started. Try again.");
            return;
          }
          const answer = startErrorWording(error);
          setFailure(answer.text);
          if (answer.checkAgain || error.status === 422) setStep({ kind: "form" });
        },
      },
    );
  }

  const busy = step.kind === "checking" || start.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Repair this failure</DialogTitle>
          <DialogDescription>
            TraceRoot reproduces the failing case on your repository in a sandbox, makes one change,
            and verifies it against the case and your healthy cases. You review the exact diff
            before anything is written to GitHub.
          </DialogDescription>
        </DialogHeader>

        {/* Nothing can change while a check or a start is in flight, so its answer is for this form. */}
        <fieldset disabled={busy} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Repository" hint="owner/name on GitHub" error={errors.repository}>
              <Input
                value={form.repository}
                onChange={(e) => set("repository")(e.target.value)}
                placeholder="acme/support-agent"
              />
            </Field>
            <Field label="Branch" error={errors.branch}>
              <Input value={form.branch} onChange={(e) => set("branch")(e.target.value)} />
            </Field>
          </div>
          <Field label="Case id" error={errors.caseId}>
            <Input value={form.caseId} onChange={(e) => set("caseId")(e.target.value)} />
          </Field>
          <Field
            label="Input"
            hint="JSON your repository's repair adapter receives. Prefilled from the trace's input."
            error={errors.input}
          >
            <textarea
              className={TEXTAREA}
              value={form.input}
              onChange={(e) => set("input")(e.target.value)}
              spellCheck={false}
            />
          </Field>
          <Field
            label="Expected"
            hint="JSON the adapter's output must contain. Write the correct answer, not what the failing run produced."
            error={errors.expected}
          >
            <textarea
              className={TEXTAREA}
              value={form.expected}
              onChange={(e) => set("expected")(e.target.value)}
              placeholder='{"tool": "refunds.create"}'
              spellCheck={false}
            />
          </Field>

          {step.kind === "blocked" && (
            <p role="alert" className="text-[13px] text-danger">
              This repository cannot start a repair: {step.text}
            </p>
          )}

          {step.kind === "review" && (
            <div className="flex flex-col gap-3 rounded border border-border p-3">
              <p className="text-[13px] font-medium">What this attempt will pin</p>
              <Pins ready={step.ready} />
              <label className={cn("flex items-start gap-2 text-[13px]")}>
                <Checkbox
                  className="mt-0.5"
                  checked={confirmed}
                  onCheckedChange={setConfirmed}
                  aria-label="Confirm the reviewed baseline"
                />
                <span>
                  The reviewed baseline above is a passing run of the healthy cases that our team
                  reviewed. The change must keep every one of those cases passing.
                </span>
              </label>
              <RiskNotice />
            </div>
          )}

          {failure && (
            <p role="alert" className="text-[13px] text-danger">
              {failure}
            </p>
          )}
        </fieldset>

        <DialogFooter className="flex flex-wrap gap-2">
          {step.kind === "review" ? (
            <>
              <Button variant="outline" onClick={() => setStep({ kind: "form" })} disabled={busy}>
                Back
              </Button>
              <Button onClick={begin} disabled={!confirmed || busy}>
                {start.isPending ? "Starting…" : "Start repair"}
              </Button>
            </>
          ) : (
            <Button onClick={check} disabled={busy}>
              {step.kind === "checking" ? "Checking…" : "Check repository"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
