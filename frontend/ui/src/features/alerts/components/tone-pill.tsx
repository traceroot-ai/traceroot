"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { AlertTone } from "./alert-display";

const TONE_STYLES: Record<AlertTone, string> = {
  ok: "bg-success-soft text-success",
  alert: "bg-danger-soft text-danger",
  warning: "bg-warning-soft text-warning",
  neutral: "bg-muted text-muted-foreground",
};

const PILL =
  "inline-flex min-w-[3.5rem] items-center justify-center rounded-[2px] border border-transparent px-1.5 py-0.5 text-[12px] font-medium";

type ToneProps = { tone: AlertTone };

/**
 * A status pill in one of the four alert tones; the Alerts and Loops lists share it.
 * With `detail` it is a button that opens the detail in a popover.
 */
export function TonePill(
  props: ToneProps &
    (
      | ({ detail?: undefined } & React.ComponentProps<"span">)
      | ({ detail: Exclude<ReactNode, undefined> } & React.ComponentProps<"button">)
    ),
) {
  if (props.detail === undefined) {
    const { tone, detail: _detail, className, ...rest } = props;
    return <span className={cn(PILL, TONE_STYLES[tone], className)} {...rest} />;
  }
  const { tone, detail, onClick, ...rest } = props;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <TonePillButton
          tone={tone}
          {...rest}
          // The pill may sit in a clickable table row; opening the detail must not open the row.
          onClick={(e) => {
            e.stopPropagation();
            onClick?.(e);
          }}
        />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3" onClick={(e) => e.stopPropagation()}>
        <p className="text-[12px] leading-relaxed text-muted-foreground">{detail}</p>
      </PopoverContent>
    </Popover>
  );
}

/** The same pill as a button, for one that opens a popover with its reason. */
export function TonePillButton({
  tone,
  className,
  ...props
}: ToneProps & React.ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        PILL,
        TONE_STYLES[tone],
        className,
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
      )}
      {...props}
    />
  );
}
