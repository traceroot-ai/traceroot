"use client";

import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Image as ImageIcon, Maximize2, SquarePlay, X } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatFieldPath, type ExternalMedia, type PathSegment } from "./external-media";

const FAILED_COPY =
  "The link may have expired, the host may be blocked, or the format may not be supported.";

function formatDuration(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * A recognised external media URL in span I/O: the value itself, a compact
 * Image/Video button beside it, and, once the user opens it, a preview panel
 * under the field. Nothing loads until then: while closed there is no <img> or
 * <video> in the DOM, and closing unmounts the element, which cancels the
 * request and stops playback.
 */
export function ExternalMediaField({
  media,
  path,
  children,
}: {
  media: ExternalMedia;
  path: readonly PathSegment[];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const label = formatFieldPath(path);
  const noun = media.kind === "image" ? "Image" : "Video";
  const Icon = media.kind === "image" ? ImageIcon : SquarePlay;
  const Chevron = open ? ChevronUp : ChevronDown;

  return (
    <>
      {children}{" "}
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${noun} preview for ${label}`}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex cursor-pointer items-center gap-1 rounded border border-sky-300 bg-sky-50 px-1.5 py-px align-baseline font-sans text-[11px] font-medium text-sky-800 hover:bg-sky-100 dark:border-sky-700 dark:bg-sky-950 dark:text-sky-200 dark:hover:bg-sky-900"
      >
        <Icon className="h-3 w-3" aria-hidden />
        {noun}
        <Chevron className="h-3 w-3" aria-hidden />
      </button>
      {open && <ExternalMediaPanel media={media} label={label} onClose={() => setOpen(false)} />}
    </>
  );
}

function ExternalMediaPanel({
  media,
  label,
  onClose,
}: {
  media: ExternalMedia;
  label: string;
  onClose: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const [enlarged, setEnlarged] = useState(false);
  const isImage = media.kind === "image";
  const Icon = isImage ? ImageIcon : SquarePlay;

  return (
    <div className="my-1.5 block overflow-hidden rounded-md border border-border bg-background font-sans">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border bg-muted/40 px-2.5 py-1.5 text-xs">
        <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 basis-24 break-all font-mono font-semibold" title={label}>
          {label || "(value)"}
        </span>
        <span className="shrink-0 text-muted-foreground">
          {media.format}
          {detail ? ` · ${detail}` : ""}
        </span>
        {isImage && !failed && (
          <button
            type="button"
            aria-label={`Enlarge image for ${label}`}
            onClick={() => setEnlarged(true)}
            className="shrink-0 cursor-pointer text-muted-foreground hover:text-foreground"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          aria-label={`Close preview for ${label}`}
          onClick={onClose}
          className="shrink-0 cursor-pointer text-muted-foreground hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {failed ? (
        <p className="px-3 py-3 text-xs text-muted-foreground">
          Couldn&apos;t load this {media.kind}. {FAILED_COPY}
        </p>
      ) : isImage ? (
        <div className="flex max-h-80 justify-center overflow-auto bg-muted/60">
          <img
            src={media.url}
            alt={`Image at ${label}`}
            referrerPolicy="no-referrer"
            decoding="async"
            onLoad={(e) =>
              setDetail(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)
            }
            onError={() => setFailed(true)}
            className="max-h-80 max-w-full object-contain"
          />
        </div>
      ) : (
        <video
          src={media.url}
          controls
          preload="metadata"
          playsInline
          onLoadedMetadata={(e) => {
            const { duration } = e.currentTarget;
            if (Number.isFinite(duration)) setDetail(formatDuration(duration));
          }}
          onError={() => setFailed(true)}
          className="block max-h-80 w-full bg-black"
        />
      )}
      {isImage && enlarged && (
        <Dialog open onOpenChange={(next) => !next && setEnlarged(false)}>
          <DialogContent aria-describedby={undefined} className="max-w-[min(96vw,1400px)]">
            <DialogHeader>
              <DialogTitle className="font-mono text-sm">{label || "(value)"}</DialogTitle>
            </DialogHeader>
            <img
              src={media.url}
              alt={`Image at ${label}`}
              referrerPolicy="no-referrer"
              onError={() => {
                setFailed(true);
                setEnlarged(false);
              }}
              className="mx-auto max-h-[80dvh] max-w-full object-contain"
            />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
