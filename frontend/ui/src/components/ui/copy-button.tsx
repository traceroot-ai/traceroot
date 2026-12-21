"use client";

import * as React from "react";
import { Copy, Check } from "lucide-react";
import { Button, type ButtonProps } from "./button";
import { Popover, PopoverAnchor, PopoverContent } from "./popover";
import { cn } from "@/lib/utils";

export interface CopyButtonProps extends Omit<ButtonProps, "onClick"> {
  value: string;
  onCopy?: () => void;
  iconClassName?: string;
  /** Text beside the icon, for a labelled button; without it the button is the icon alone. */
  label?: string;
  /** The text while the check shows; defaults to `label`. */
  copiedLabel?: string;
}

/**
 * Copy button that shows a check icon after copying
 */
const CopyButton = React.forwardRef<HTMLButtonElement, CopyButtonProps>(
  (
    {
      value,
      onCopy,
      className,
      iconClassName,
      label,
      copiedLabel,
      variant = "ghost",
      size = "sm",
      ...props
    },
    ref,
  ) => {
    const [copied, setCopied] = React.useState(false);
    const [copyError, setCopyError] = React.useState(false);
    const errorId = React.useId();
    const resetTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const copyAttempt = React.useRef(0);

    React.useEffect(
      () => () => {
        copyAttempt.current += 1;
        if (resetTimer.current) clearTimeout(resetTimer.current);
      },
      [],
    );

    const handleCopy = async () => {
      const attempt = ++copyAttempt.current;
      if (resetTimer.current) clearTimeout(resetTimer.current);
      setCopied(false);
      setCopyError(false);
      try {
        await navigator.clipboard.writeText(value);
      } catch {
        if (attempt === copyAttempt.current) setCopyError(true);
        return;
      }
      if (attempt !== copyAttempt.current) return;
      setCopied(true);
      resetTimer.current = setTimeout(() => setCopied(false), 2000);
      onCopy?.();
    };

    return (
      <Popover open={copyError} onOpenChange={setCopyError}>
        <PopoverAnchor asChild>
          <Button
            ref={ref}
            variant={variant}
            size={size}
            className={cn(label ? "h-7 gap-1.5 px-2.5" : "h-7 w-7 p-0", className)}
            onClick={handleCopy}
            {...props}
            aria-label={props["aria-label"] ?? props.title ?? label ?? "Copy"}
            title={props.title ?? props["aria-label"] ?? label ?? "Copy"}
            aria-describedby={
              copyError
                ? [props["aria-describedby"], errorId].filter(Boolean).join(" ")
                : props["aria-describedby"]
            }
          >
            {copied ? (
              <Check className={cn("h-3.5 w-3.5 text-success", iconClassName)} />
            ) : (
              <Copy className={cn("h-3.5 w-3.5", iconClassName)} />
            )}
            {label && <span>{copied ? (copiedLabel ?? label) : label}</span>}
          </Button>
        </PopoverAnchor>
        <PopoverContent
          id={errorId}
          role="alert"
          className="w-auto max-w-[calc(100vw-2rem)] px-3 py-2 text-xs"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          Could not copy to clipboard. Try again.
        </PopoverContent>
      </Popover>
    );
  },
);
CopyButton.displayName = "CopyButton";

export { CopyButton };
