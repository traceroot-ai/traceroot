import { render, within } from "@testing-library/react";
import { TraceListTable } from "@/features/traces/components/TraceListTable";

/**
 * The traces page's error mark, for tests that check an evaluation page marks its errors
 * the same way: the error count on a failed trace's row in the traces list.
 */

/** The classes that set how a mark looks (fill, colour, border, shape, padding, type), not
 *  how it sits in its cell. */
export function lookOf(el: Element): string[] {
  return el.className
    .split(/\s+/)
    .filter((c) => /^(bg-|text-|border|rounded|font-|leading-|p[xy]?-)/.test(c))
    .sort();
}

/** How the traces list marks a failed trace: the error count on its row. */
export function traceErrorMark(): Element {
  const { container } = render(
    <TraceListTable
      projectId="p1"
      traces={[
        {
          trace_id: "t1",
          project_id: "p1",
          name: "run",
          trace_start_time: "2026-07-17T10:24:00Z",
          user_id: null,
          session_id: null,
          span_count: 3,
          duration_ms: 120,
          error_count: 2,
          input: "in",
          output: "out",
        },
      ]}
      selectedTraceId={null}
      onSelectTrace={() => {}}
      visibleColumns={["errors"]}
    />,
  );
  return within(container).getByText("2");
}
