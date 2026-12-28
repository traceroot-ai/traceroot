"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { ReviewedCandidateFile } from "@/lib/repairs/candidate-review";
import {
  countHiddenCharacters,
  showHiddenCharacters,
  splitHiddenCharacters,
} from "../hidden-characters";

/** A file whose diff is this long starts collapsed; it counts once opened and scrolled to its end. */
export const COLLAPSED_DIFF_LINES = 300;

const CHANGE_LABEL: Record<ReviewedCandidateFile["change"], string> = {
  modified: "Modified",
  added: "Added",
  deleted: "Deleted",
};

function lineClass(line: string): string {
  if (line.startsWith("diff --git") || line.startsWith("---") || line.startsWith("+++")) {
    return "text-muted-foreground";
  }
  if (line.startsWith("@@")) return "bg-info-soft text-info";
  if (line.startsWith("+")) return "bg-success-soft text-success";
  if (line.startsWith("-")) return "bg-danger-soft text-danger";
  return "text-foreground";
}

/** How many hidden characters a file's path and diff show, one marker each. */
export function hiddenCharactersIn(file: Pick<ReviewedCandidateFile, "path" | "diff">): number {
  return countHiddenCharacters(file.path) + countHiddenCharacters(file.diff);
}

/** Text with every hidden character shown as a marked code point instead. */
function Visible({ text }: { text: string }) {
  if (countHiddenCharacters(text) === 0) return <>{text}</>;
  return (
    <>
      {splitHiddenCharacters(text).map((part, index) =>
        part.codePoint === null ? (
          <span key={index}>{part.text}</span>
        ) : (
          <span
            key={index}
            title={`Hidden character ${part.codePoint}`}
            className="rounded-sm border border-warning-border bg-warning-soft text-warning"
          >
            {`<${part.codePoint}>`}
          </span>
        ),
      )}
    </>
  );
}

function FileDiff({
  file,
  open,
  seen,
  onToggle,
  onSeen,
}: {
  file: ReviewedCandidateFile;
  open: boolean;
  seen: boolean;
  onToggle: (path: string) => void;
  onSeen: (path: string) => void;
}) {
  const lines = file.diff.endsWith("\n")
    ? file.diff.slice(0, -1).split("\n")
    : file.diff.split("\n");
  const hidden = hiddenCharactersIn(file);
  const end = useRef<HTMLDivElement>(null);
  const { path } = file;

  // The file counts once the end of its diff has been on screen: the marker after
  // its last line is inside the diff's own scroll box, so it shows only when the box
  // is scrolled to the bottom and the box's bottom is in the window. Rendering alone
  // never counts, and a browser that cannot report this counts nothing.
  useEffect(() => {
    const target = end.current;
    if (!open || seen || !target || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onSeen(path);
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [open, seen, onSeen, path]);

  return (
    <section
      className="rounded border border-border"
      aria-label={`Diff of ${showHiddenCharacters(path)}`}
      data-path={path}
    >
      <button
        type="button"
        onClick={() => onToggle(path)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left hover:bg-muted"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
        <span
          className="min-w-0 flex-1 truncate font-mono text-[12px]"
          title={showHiddenCharacters(path)}
        >
          <Visible text={path} />
        </span>
        <Badge variant="outline">{CHANGE_LABEL[file.change]}</Badge>
        <span className="shrink-0 text-[12px] text-muted-foreground">{lines.length} lines</span>
        <span
          className={cn("shrink-0 text-[12px]", seen ? "text-success" : "text-muted-foreground")}
        >
          {seen ? "Seen to the end" : open ? "Scroll to the end" : "Open to review"}
        </span>
      </button>
      {hidden > 0 && (
        <p
          role="alert"
          className="border-t border-warning-border bg-warning-soft px-3 py-2 text-[12px] text-foreground"
        >
          This file has {hidden} hidden or bidirectional {hidden === 1 ? "character" : "characters"}
          , each shown as its code point, such as <span className="font-mono">{"<U+202E>"}</span>.
          Such characters can make code read differently from how it runs.
        </p>
      )}
      {open && (
        <pre
          data-testid="file-diff"
          className="max-h-[640px] overflow-auto border-t border-border text-[12px] leading-5"
        >
          {lines.map((line, index) => (
            <div
              key={index}
              data-line
              className={cn("whitespace-pre-wrap px-3 [overflow-wrap:anywhere]", lineClass(line))}
            >
              {line === "" ? " " : <Visible text={line} />}
            </div>
          ))}
          <div ref={end} aria-hidden className="h-px" />
        </pre>
      )}
    </section>
  );
}

/**
 * The verified change, one section per file, exactly as the server checked it
 * against the sealed manifest. Long lines wrap; long files start collapsed.
 * `onReviewedChange` reports how many files have been seen to the end, so approval
 * can wait for all of them. Remount (key it) to start a new review.
 */
export function CandidateDiff({
  files,
  onReviewedChange,
}: {
  files: ReviewedCandidateFile[];
  onReviewedChange: (reviewed: number) => void;
}) {
  const [open, setOpen] = useState<Set<string>>(
    () =>
      new Set(
        files
          .filter((f) => f.diff.split("\n").length - 1 <= COLLAPSED_DIFF_LINES)
          .map((f) => f.path),
      ),
  );
  const [seen, setSeen] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    onReviewedChange(seen.size);
  }, [seen, onReviewedChange]);

  const toggle = useCallback((path: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);
  const markSeen = useCallback((path: string) => {
    setSeen((current) => (current.has(path) ? current : new Set(current).add(path)));
  }, []);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {files.map((file) => (
        <FileDiff
          key={file.path}
          file={file}
          open={open.has(file.path)}
          seen={seen.has(file.path)}
          onToggle={toggle}
          onSeen={markSeen}
        />
      ))}
    </div>
  );
}
