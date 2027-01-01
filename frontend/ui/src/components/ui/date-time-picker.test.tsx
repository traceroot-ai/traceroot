// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DateRangePicker } from "./date-time-picker";

afterEach(cleanup);

describe("DateRangePicker retention clamp", () => {
  it("applies the entered range unchanged when no minDate is set", () => {
    const onApply = vi.fn();
    const start = new Date("2020-01-01T00:00:00Z");
    const end = new Date("2020-02-01T00:00:00Z");
    render(<DateRangePicker startDate={start} endDate={end} onApply={onApply} />);
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApply).toHaveBeenCalledWith(start, end);
  });

  it("snaps an out-of-window start up to the cutoff on apply", () => {
    const onApply = vi.fn();
    const minDate = new Date(Date.now() - 15 * 86_400_000);
    render(
      <DateRangePicker
        startDate={new Date("2020-01-01T00:00:00Z")} // far before the cutoff
        endDate={new Date()}
        onApply={onApply}
        minDate={minDate}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    const [appliedStart] = onApply.mock.calls[0];
    expect(appliedStart).toBe(minDate); // pulled forward to the retention cutoff
  });

  it("collapses a fully out-of-window range to [cutoff, now]", () => {
    const onApply = vi.fn();
    const minDate = new Date(Date.now() - 15 * 86_400_000);
    render(
      <DateRangePicker
        startDate={new Date("2020-01-01T00:00:00Z")}
        endDate={new Date("2020-02-01T00:00:00Z")} // also before the cutoff
        onApply={onApply}
        minDate={minDate}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    const [appliedStart, appliedEnd] = onApply.mock.calls[0];
    expect(appliedStart).toBe(minDate);
    // end was before the cutoff, so it resets to ~now rather than inverting
    expect(appliedEnd.getTime()).toBeGreaterThan(minDate.getTime());
  });

  it("leaves an in-window start untouched", () => {
    const onApply = vi.fn();
    const minDate = new Date(Date.now() - 15 * 86_400_000);
    const recentStart = new Date(Date.now() - 5 * 86_400_000); // inside the window
    render(
      <DateRangePicker
        startDate={recentStart}
        endDate={new Date()}
        onApply={onApply}
        minDate={minDate}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    const [appliedStart] = onApply.mock.calls[0];
    expect(appliedStart).toBe(recentStart);
  });
});

describe("DateRangePicker sanitized input parsing", () => {
  it.each([
    {
      field: "year",
      placeholder: "yyyy",
      raw: "202512",
      displayed: "2025",
      expectedIso: "2025-03-10T04:15:00.000Z",
    },
    {
      field: "month",
      placeholder: "mm",
      raw: "0102",
      displayed: "01",
      expectedIso: "2026-01-10T04:15:00.000Z",
    },
    {
      field: "day",
      placeholder: "dd",
      raw: "159",
      displayed: "15",
      expectedIso: "2026-03-15T04:15:00.000Z",
    },
    {
      field: "hour",
      placeholder: "12",
      raw: "059",
      displayed: "05",
      expectedIso: "2026-03-10T05:15:00.000Z",
    },
    {
      field: "minute",
      placeholder: "00",
      raw: "209",
      displayed: "20",
      expectedIso: "2026-03-10T04:20:00.000Z",
    },
  ])(
    "applies the sanitized $field value when extra digits are pasted",
    ({ placeholder, raw, displayed, expectedIso }) => {
      const onApply = vi.fn();
      const start = new Date("2026-03-10T04:15:00Z");
      const end = new Date("2026-03-11T04:15:00Z");
      render(<DateRangePicker startDate={start} endDate={end} onApply={onApply} />);

      const [input] = screen.getAllByPlaceholderText(placeholder);
      fireEvent.change(input, { target: { value: raw } });
      expect((input as HTMLInputElement).value).toBe(displayed);

      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      const [appliedStart] = onApply.mock.calls[0];
      expect(appliedStart.toISOString()).toBe(expectedIso);
    },
  );

  it("strips leading non-digits before parsing and clears on non-digits only", () => {
    const onApply = vi.fn();
    const start = new Date("2026-03-10T04:15:00Z");
    const end = new Date("2026-03-11T04:15:00Z");
    render(<DateRangePicker startDate={start} endDate={end} onApply={onApply} />);

    const [startMonth] = screen.getAllByPlaceholderText("mm");
    fireEvent.change(startMonth, { target: { value: "abc01" } });
    expect((startMonth as HTMLInputElement).value).toBe("01");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApply.mock.calls[0][0].toISOString()).toBe("2026-01-10T04:15:00.000Z");

    fireEvent.change(startMonth, { target: { value: "abc" } });
    expect((startMonth as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApply.mock.calls[1][0]).toBeNull();
  });
});
