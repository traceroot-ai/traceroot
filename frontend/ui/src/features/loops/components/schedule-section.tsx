"use client";

import { useEffect, useMemo, useState } from "react";
import {
  MAX_INTERVAL_HOURS,
  loopScheduleSchema,
  storedScheduleSchema,
  type LoopSchedule,
  type LoopScheduleInput,
} from "@traceroot/core/loops/pure";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { FieldLabel, SectionBox } from "@/features/dashboards/components/SectionBox";
import { describeNextRun, hourLabel, weekdayName } from "../loop-display";

/** What the section edits: every field is kept while the kind changes, so flipping back loses nothing. */
export interface ScheduleDraft {
  kind: "interval" | "daily" | "weekly";
  intervalHours: number;
  weekday: number;
  hour: number;
  timezone: string;
}

export const DEFAULT_SCHEDULE_DRAFT: ScheduleDraft = {
  kind: "daily",
  intervalHours: 6,
  weekday: 1,
  hour: 9,
  timezone: "UTC",
};

/** The draft as the route takes it: only the fields its kind uses. */
export function draftToSchedule(draft: ScheduleDraft): LoopScheduleInput {
  switch (draft.kind) {
    case "interval":
      return { kind: "interval", intervalHours: draft.intervalHours };
    case "daily":
      return { kind: "daily", hour: draft.hour, timezone: draft.timezone };
    case "weekly":
      return { kind: "weekly", weekday: draft.weekday, hour: draft.hour, timezone: draft.timezone };
  }
}

/** A stored schedule as a draft; the fields its kind does not use come from `fallback`. */
export function draftFromSchedule(schedule: LoopSchedule, fallback: ScheduleDraft): ScheduleDraft {
  switch (schedule.kind) {
    case "interval":
      return { ...fallback, kind: "interval", intervalHours: schedule.intervalHours };
    case "daily":
      return { ...fallback, kind: "daily", hour: schedule.hour, timezone: schedule.timezone };
    case "weekly":
      return {
        ...fallback,
        kind: "weekly",
        weekday: schedule.weekday,
        hour: schedule.hour,
        timezone: schedule.timezone,
      };
  }
}

/** The first problem with saving a draft, in the route's own words, or null. */
export function scheduleProblem(draft: ScheduleDraft): string | null {
  const parsed = loopScheduleSchema.safeParse(draftToSchedule(draft));
  return parsed.success ? null : parsed.error.issues[0].message;
}

const INTERVAL_CHOICES = [1, 2, 3, 4, 6, 8, 12, MAX_INTERVAL_HOURS];
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];

/** Every zone the runtime knows, UTC first; a stored zone the list lacks is added so it still shows. */
function timezoneChoices(current: string): string[] {
  const all =
    typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const zones = ["UTC", ...all.filter((z) => z !== "UTC")];
  return !current || zones.includes(current) ? zones : [current, ...zones];
}

interface ScheduleSectionProps {
  value: ScheduleDraft;
  onChange: (value: ScheduleDraft) => void;
  /** The instant the next run is counted from; tests pin it. */
  now?: Date;
  /** The loop is paused: the next run comes only once it is resumed. */
  paused?: boolean;
}

/**
 * When the loop runs: every N hours, daily or weekly at an hour in a zone,
 * with the next run shown in that zone so the choice is checkable at a glance.
 */
export function ScheduleSection({ value, onChange, now, paused }: ScheduleSectionProps) {
  const set = (patch: Partial<ScheduleDraft>) => onChange({ ...value, ...patch });
  // Radix Select inside a form can report "" while its value changes during
  // hydration; taking it would clear the zone (and crash the list) or zero the hour.
  const pick = (apply: (v: string) => Partial<ScheduleDraft>) => (v: string) => {
    if (v !== "") set(apply(v));
  };
  const zones = useMemo(() => timezoneChoices(value.timezone), [value.timezone]);
  const preview = storedScheduleSchema.safeParse(draftToSchedule(value));
  const legacyOffset = preview.success && scheduleProblem(value) !== null;
  // The clock is read after mount: a server render and the browser's hydration
  // would otherwise print different times and trip a hydration mismatch.
  const [mountedAt, setMountedAt] = useState<Date | null>(null);
  useEffect(() => setMountedAt(new Date()), []);
  const at = now ?? mountedAt;
  const next = preview.success && at ? describeNextRun(preview.data, at) : null;

  const field = (label: string, control: React.ReactNode, width = "w-36") => (
    <div className={width}>
      <FieldLabel>{label}</FieldLabel>
      {control}
    </div>
  );

  return (
    <SectionBox label="Schedule">
      <div className="p-4">
        <div className="flex flex-wrap items-end gap-3">
          {field(
            "Runs",
            <Select
              value={value.kind}
              onValueChange={pick((kind) => ({ kind: kind as ScheduleDraft["kind"] }))}
            >
              <SelectTrigger aria-label="Schedule kind">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="interval">Interval</SelectItem>
                <SelectItem value="daily">Daily</SelectItem>
                <SelectItem value="weekly">Weekly</SelectItem>
              </SelectContent>
            </Select>,
          )}
          {value.kind === "interval" &&
            field(
              "Every",
              <Select
                value={String(value.intervalHours)}
                onValueChange={pick((h) => ({ intervalHours: Number(h) }))}
              >
                <SelectTrigger aria-label="Interval hours">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INTERVAL_CHOICES.map((h) => (
                    <SelectItem key={h} value={String(h)}>
                      {h === 1 ? "1 hour" : `${h} hours`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>,
              "w-28",
            )}
          {value.kind === "weekly" &&
            field(
              "On",
              <Select
                value={String(value.weekday)}
                onValueChange={pick((d) => ({ weekday: Number(d) }))}
              >
                <SelectTrigger aria-label="Weekday">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {WEEKDAYS.map((d) => (
                    <SelectItem key={d} value={String(d)}>
                      {weekdayName(d)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>,
            )}
          {value.kind !== "interval" &&
            field(
              "At",
              <Select value={String(value.hour)} onValueChange={pick((h) => ({ hour: Number(h) }))}>
                <SelectTrigger aria-label="Hour">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {HOURS.map((h) => (
                    <SelectItem key={h} value={String(h)}>
                      {hourLabel(h)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>,
              "w-24",
            )}
          {value.kind !== "interval" &&
            field(
              "Timezone",
              <Select value={value.timezone} onValueChange={pick((timezone) => ({ timezone }))}>
                <SelectTrigger aria-label="Timezone">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {zones.map((z) => (
                    <SelectItem key={z} value={z}>
                      {z}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>,
              "w-56",
            )}
        </div>
        <p className="mt-3 text-[12px] text-muted-foreground" data-testid="next-run">
          {!preview.success ? (
            <span className="text-destructive">{preview.error.issues[0].message}</span>
          ) : (
            <>
              {paused ? "Next run once resumed:" : "Next run:"}{" "}
              <span className="text-foreground">{next}</span>
              {value.kind === "interval" ? " (counted from now)" : ""}
            </>
          )}
        </p>
        {legacyOffset && (
          <p className="mt-1 text-[12px] text-destructive">
            Choose a named timezone before saving.
          </p>
        )}
      </div>
    </SectionBox>
  );
}
