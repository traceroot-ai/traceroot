"use client";

import type { LoopStatus } from "@traceroot/core/loops/pure";
// The Alerts list's pills, so a loop's status reads like an alert's.
import { TonePill } from "@/features/alerts/components/tone-pill";
import { STATUS_LABEL, STATUS_TONE, pauseDetail } from "../loop-display";

interface LoopStatusBadgeProps {
  status: LoopStatus;
  failureStreak: number;
  className?: string;
}

/** Active / Paused / Paused by system; the last opens the reason the system stopped the loop. */
export function LoopStatusBadge({ status, failureStreak, className }: LoopStatusBadgeProps) {
  return (
    <TonePill
      tone={STATUS_TONE[status]}
      detail={pauseDetail(status, failureStreak)}
      className={className}
    >
      {STATUS_LABEL[status]}
    </TonePill>
  );
}
