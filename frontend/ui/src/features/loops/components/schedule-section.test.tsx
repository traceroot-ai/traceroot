// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, fireEvent } from "@testing-library/react";
import {
  DEFAULT_SCHEDULE_DRAFT,
  ScheduleSection,
  draftFromSchedule,
  draftToSchedule,
  scheduleProblem,
  type ScheduleDraft,
} from "./schedule-section";

// Radix Select renders through a portal; a native <select> drives onValueChange.
// The trigger's aria-label becomes the <select>'s, so tests find a control by name.
vi.mock("@/components/ui/select", () => {
  const SelectTrigger = (_props: { "aria-label"?: string }) => null;
  return {
    Select: ({
      value,
      onValueChange,
      children,
    }: {
      value: string;
      onValueChange: (v: string) => void;
      children: React.ReactNode;
    }) => {
      const trigger = (Array.isArray(children) ? children : [children]).find(
        (c: React.ReactElement) => c?.type === SelectTrigger,
      ) as React.ReactElement<{ "aria-label"?: string }> | undefined;
      return (
        <select
          aria-label={trigger?.props["aria-label"]}
          value={value}
          onChange={(e) => onValueChange(e.target.value)}
        >
          {children}
        </select>
      );
    },
    SelectTrigger,
    SelectValue: () => null,
    SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
      <option value={value}>{children}</option>
    ),
  };
});

afterEach(cleanup);

const NOW = new Date("2026-11-11T12:00:00Z");
const draft = (over: Partial<ScheduleDraft> = {}): ScheduleDraft => ({
  ...DEFAULT_SCHEDULE_DRAFT,
  timezone: "Europe/Berlin",
  ...over,
});

describe("draftToSchedule / scheduleProblem", () => {
  it("keeps only the fields the kind uses", () => {
    expect(draftToSchedule(draft({ kind: "interval", intervalHours: 4 }))).toEqual({
      kind: "interval",
      intervalHours: 4,
    });
    expect(draftToSchedule(draft({ kind: "daily", hour: 7 }))).toEqual({
      kind: "daily",
      hour: 7,
      timezone: "Europe/Berlin",
    });
    expect(draftToSchedule(draft({ kind: "weekly", weekday: 3 }))).toEqual({
      kind: "weekly",
      weekday: 3,
      hour: 9,
      timezone: "Europe/Berlin",
    });
  });

  it("reports the route's own message for an invalid draft", () => {
    expect(scheduleProblem(draft())).toBeNull();
    expect(scheduleProblem(draft({ timezone: "Mars/Olympus" }))).toBe(
      "timezone must be a valid IANA timezone name",
    );
    expect(scheduleProblem(draft({ kind: "interval", intervalHours: 30 }))).toContain(
      "intervalHours",
    );
    expect(scheduleProblem(draft({ kind: "daily", hour: 24 }))).toContain("hour");
  });
});

describe("ScheduleSection", () => {
  it("shows the next run in the Loop's own zone", () => {
    render(<ScheduleSection value={draft()} onChange={() => {}} now={NOW} />);
    expect(screen.getByTestId("next-run").textContent).toBe("Next run: Thu 12 Nov, 09:00 CET");
  });

  it("previews a stored offset without allowing it to be saved again", () => {
    const legacy = draftFromSchedule(
      { kind: "daily", hour: 9, timezone: "-05:00" },
      DEFAULT_SCHEDULE_DRAFT,
    );
    const { rerender } = render(<ScheduleSection value={legacy} onChange={() => {}} now={NOW} />);

    expect(screen.getByTestId("next-run").textContent).toMatch(/^Next run: Wed 11 Nov, 09:00/);
    expect(screen.getByText("Choose a named timezone before saving.")).toBeTruthy();
    expect(scheduleProblem(legacy)).not.toBeNull();

    const updated = { ...legacy, timezone: "UTC" };
    rerender(<ScheduleSection value={updated} onChange={() => {}} now={NOW} />);
    expect(screen.queryByText("Choose a named timezone before saving.")).toBeNull();
    expect(scheduleProblem(updated)).toBeNull();
  });

  it("previews a stored weekly offset in its own timezone until a named zone is chosen", () => {
    const legacy = draftFromSchedule(
      { kind: "weekly", weekday: 3, hour: 17, timezone: "+05:30" },
      DEFAULT_SCHEDULE_DRAFT,
    );
    const { rerender } = render(<ScheduleSection value={legacy} onChange={() => {}} now={NOW} />);

    // At noon UTC it is already 17:30 there, so this Wednesday's slot has passed.
    expect(screen.getByTestId("next-run").textContent).toMatch(/^Next run: Wed 18 Nov, 17:00/);
    expect(screen.getByText("Choose a named timezone before saving.")).toBeTruthy();

    rerender(
      <ScheduleSection value={{ ...legacy, timezone: "UTC" }} onChange={() => {}} now={NOW} />,
    );
    expect(screen.getByTestId("next-run").textContent).toBe("Next run: Wed 11 Nov, 17:00 UTC");
  });

  it("shows an interval's next run in UTC, counted from now", () => {
    render(
      <ScheduleSection
        value={draft({ kind: "interval", intervalHours: 6 })}
        onChange={() => {}}
        now={NOW}
      />,
    );
    expect(screen.getByTestId("next-run").textContent).toBe(
      "Next run: Wed 11 Nov, 18:00 UTC (counted from now)",
    );
  });

  it("labels the next run of a paused loop as the one once resumed", () => {
    render(<ScheduleSection value={draft()} onChange={() => {}} now={NOW} paused />);
    expect(screen.getByTestId("next-run").textContent).toBe(
      "Next run once resumed: Thu 12 Nov, 09:00 CET",
    );
  });

  it("offers the fields of the chosen kind only", () => {
    const { rerender } = render(
      <ScheduleSection value={draft({ kind: "interval" })} onChange={() => {}} now={NOW} />,
    );
    expect(screen.queryByLabelText("Hour")).toBeNull();
    expect(screen.queryByLabelText("Timezone")).toBeNull();
    expect(screen.getByLabelText("Interval hours")).toBeTruthy();
    rerender(<ScheduleSection value={draft({ kind: "weekly" })} onChange={() => {}} now={NOW} />);
    expect(screen.getByLabelText("Weekday")).toBeTruthy();
    expect(screen.getByLabelText("Hour")).toBeTruthy();
    expect(screen.getByLabelText("Timezone")).toBeTruthy();
    expect(screen.queryByLabelText("Interval hours")).toBeNull();
  });

  it("changes one field at a time and keeps the others", () => {
    const onChange = vi.fn();
    render(
      <ScheduleSection
        value={draft({ kind: "weekly", weekday: 1 })}
        onChange={onChange}
        now={NOW}
      />,
    );
    fireEvent.change(screen.getByLabelText("Weekday"), { target: { value: "5" } });
    expect(onChange).toHaveBeenCalledWith(draft({ kind: "weekly", weekday: 5 }));
    fireEvent.change(screen.getByLabelText("Schedule kind"), { target: { value: "interval" } });
    expect(onChange).toHaveBeenLastCalledWith(draft({ kind: "interval", weekday: 1 }));
  });

  it("ignores the empty value a Select reports while hydrating, so no field is cleared", () => {
    const onChange = vi.fn();
    render(<ScheduleSection value={draft()} onChange={onChange} now={NOW} />);
    fireEvent.change(screen.getByLabelText("Timezone"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Hour"), { target: { value: "" } });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows the problem instead of a next run for an invalid draft", () => {
    render(
      <ScheduleSection value={draft({ timezone: "Mars/Olympus" })} onChange={() => {}} now={NOW} />,
    );
    expect(screen.getByTestId("next-run").textContent).toBe(
      "timezone must be a valid IANA timezone name",
    );
  });
});
