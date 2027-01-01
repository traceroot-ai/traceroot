"use client";

import { useEffect, useMemo, useState } from "react";
import {
  MAX_INTERVAL_HOURS,
  loopScheduleSchema,
  scheduleToColumns,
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
import { describeNextRun, formatInZone, hourLabel, weekdayName } from "../loop-display";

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

/** The draft as the route reads it, or its first problem in the route's own words. */
function checkSchedule(
  draft: ScheduleDraft,
): { schedule: LoopSchedule; problem: null } | { schedule: null; problem: string } {
  const parsed = loopScheduleSchema.safeParse(draftToSchedule(draft));
  return parsed.success
    ? { schedule: parsed.data, problem: null }
    : { schedule: null, problem: parsed.error.issues[0].message };
}

/** The first problem with a draft, in the route's own words, or null. */
export function scheduleProblem(draft: ScheduleDraft): string | null {
  return checkSchedule(draft).problem;
}

/** Whether a draft still spells `stored`, so saving it leaves the schedule, and its next run, alone. */
export function draftKeepsSchedule(draft: ScheduleDraft, stored: LoopSchedule): boolean {
  const { schedule } = checkSchedule(draft);
  if (schedule === null) return false;
  const edited = scheduleToColumns(schedule);
  const saved = scheduleToColumns(stored);
  return (
    edited.scheduleKind === saved.scheduleKind &&
    edited.intervalHours === saved.intervalHours &&
    edited.weekday === saved.weekday &&
    edited.hour === saved.hour &&
    edited.timezone === saved.timezone
  );
}

/** The run the section announces: the one already scheduled, else the first after `at`. */
function nextRunText(schedule: LoopSchedule, scheduled: Date | null, at: Date | null) {
  if (scheduled) {
    return formatInZone(scheduled, schedule.kind === "interval" ? null : schedule.timezone);
  }
  return at ? describeNextRun(schedule, at) : null;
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
  /**
   * The run already scheduled, for an active loop whose draft still matches its
   * saved schedule: saving leaves it alone, so it is shown as it is rather than
   * counted from now.
   */
  nextRunAt?: string | null;
}

/**
 * When the loop runs: every N hours, daily or weekly at an hour in a zone,
 * with the next run shown in that zone so the choice is checkable at a glance.
 */
export function ScheduleSection({ value, onChange, now, paused, nextRunAt }: ScheduleSectionProps) {
  const set = (patch: Partial<ScheduleDraft>) => onChange({ ...value, ...patch });
  // Radix Select inside a form can report "" while its value changes during
  // hydration; taking it would clear the zone (and crash the list) or zero the hour.
  const pick = (apply: (v: string) => Partial<ScheduleDraft>) => (v: string) => {
    if (v !== "") set(apply(v));
  };
  const zones = useMemo(() => timezoneChoices(value.timezone), [value.timezone]);
  const { schedule, problem } = checkSchedule(value);
  // The clock is read after mount: a server render and the browser's hydration
  // would otherwise print different times and trip a hydration mismatch.
  const [mountedAt, setMountedAt] = useState<Date | null>(null);
  useEffect(() => setMountedAt(new Date()), []);
  const at = now ?? mountedAt;
  const scheduled = nextRunAt ? new Date(nextRunAt) : null;
  const next = schedule ? nextRunText(schedule, scheduled, at) : null;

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
          {problem ? (
            <span className="text-destructive">{problem}</span>
          ) : (
            <>
              {paused ? "Next run once resumed:" : "Next run:"}{" "}
              <span className="text-foreground">{next}</span>
              {value.kind === "interval" && !scheduled ? " (counted from now)" : ""}
            </>
          )}
        </p>
      </div>
    </SectionBox>
  );
}
