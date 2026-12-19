"use client";

import { isDecisionAdapter, isDecisionModelId } from "@traceroot/core/llm-providers";
import type { ModelSelection } from "@/features/ai-assistant/components/model-selector";

const SAFETY_PROMPT_PATTERN =
  /\b(safety|security|insecure|prompt[-_\s]+injections?|jailbreak[a-z]*|pii|unsafe(?:ly)?|harmful(?:ly)?|credentials?|secrets?|exfiltrat[a-z]*|unauthorized|malicious(?:ly)?)\b/i;

/**
 * True when a detector's template or prompt checks for safety/security issues,
 * where a judge vulnerable to adversarial trace text silently misses real hits.
 */
export function isSafetyShapedDetector({
  template,
  prompt,
}: {
  template?: string | null;
  prompt?: string | null;
}): boolean {
  if (template === "safety") return true;
  return typeof prompt === "string" && SAFETY_PROMPT_PATTERN.test(prompt);
}

/**
 * True when the selection routes to a BYOK chat LLM judge (as opposed to a
 * hosted system model or a structured decision endpoint like TypeSafe/Decisions).
 */
export function isByokChatJudge(
  selection: Pick<ModelSelection, "source" | "model" | "adapter">,
): boolean {
  if (selection.source !== "byok") return false;
  if (isDecisionAdapter(selection.adapter)) return false;
  if (selection.model && isDecisionModelId(selection.model)) return false;
  return true;
}

interface DetectorModelHintProps {
  selection: Pick<ModelSelection, "source" | "model" | "adapter">;
  template?: string | null;
  prompt?: string | null;
}

export function DetectorModelHint({ selection, template, prompt }: DetectorModelHintProps) {
  const byokChat = isByokChatJudge(selection);
  const safetyShaped = isSafetyShapedDetector({ template, prompt });

  return (
    <>
      <p className="mt-1 text-[12px] text-muted-foreground">
        Used to evaluate each trace for this detector.
      </p>
      {byokChat && (
        <p
          role="note"
          className={
            safetyShaped
              ? "mt-2 border border-warning-border bg-warning-soft p-2 text-[12px] text-warning"
              : "mt-2 border border-border bg-muted p-2 text-[12px] text-muted-foreground"
          }
        >
          <span className={safetyShaped ? "font-medium" : "font-medium text-foreground"}>
            Judge robustness varies by model.
          </span>{" "}
          {safetyShaped
            ? "Smaller or weaker BYOK models are easier to mislead via adversarial text inside trace payloads on safety detectors. Validate against adversarial traces, or use a frontier or decision model."
            : "Smaller or weaker BYOK models are easier to mislead via claims inside trace payloads (such as \u201ctest fixture\u201d or \u201cfalse positive\u201d). Validate critical detectors against representative traces."}
        </p>
      )}
    </>
  );
}
