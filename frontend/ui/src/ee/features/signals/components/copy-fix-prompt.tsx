"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { SignalDetail } from "../hooks";
import { buildSignalFixPrompt, COPY_FIX_PROMPT_LABEL } from "../fix-prompt";

interface CopyFixPromptProps {
  detail: SignalDetail;
  projectId: string;
}

/**
 * Preview and copy a coding-agent fix prompt built from the Signal's existing
 * context, evidence, and RCA result. Renders nothing when no reliable
 * recommendation exists yet.
 */
export function CopyFixPrompt({ detail, projectId }: CopyFixPromptProps) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const origin = typeof window !== "undefined" ? window.location.origin : undefined;
  const prompt = useMemo(
    () => buildSignalFixPrompt(detail, projectId, origin),
    [detail, projectId, origin],
  );

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  if (!prompt) return null;

  const handleCopy = async () => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    try {
      if (!navigator?.clipboard?.writeText) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(prompt);
      setCopyState("copied");
      resetTimerRef.current = setTimeout(() => {
        resetTimerRef.current = null;
        setCopyState("idle");
      }, 2000);
    } catch {
      setCopyState("failed");
      setPreviewOpen(true);
    }
  };

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={handleCopy} className="gap-1.5">
          {copyState === "copied" ? (
            <Check className="h-3.5 w-3.5" aria-hidden />
          ) : (
            <Copy className="h-3.5 w-3.5" aria-hidden />
          )}
          {copyState === "copied" ? "Copied" : COPY_FIX_PROMPT_LABEL}
        </Button>
        <button
          type="button"
          onClick={() => setPreviewOpen((open) => !open)}
          aria-expanded={previewOpen}
          className="inline-flex items-center gap-1 text-[12px] text-muted-foreground hover:text-foreground"
        >
          {previewOpen ? (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
          )}
          {previewOpen ? "Hide prompt" : "Preview prompt"}
        </button>
      </div>
      {copyState === "failed" && (
        <p role="alert" className="text-[12px] text-destructive">
          Could not copy automatically. Select the prompt text below and copy it manually.
        </p>
      )}
      {previewOpen && (
        <pre
          tabIndex={0}
          aria-label="Fix prompt preview"
          className="max-h-72 select-text overflow-auto whitespace-pre-wrap break-words rounded-[2px] border border-border bg-muted/40 p-3 font-mono text-[12px] leading-relaxed text-foreground"
        >
          {prompt}
        </pre>
      )}
    </div>
  );
}
