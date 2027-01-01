"use client";

import * as React from "react";
import { useVirtualizer, type Range } from "@tanstack/react-virtual";
import { TBody } from "@/components/ui/table";
import { CaseGroup } from "./case-group";
import { groupHeightEstimate, overscanFor, windowIndexes } from "./case-window";
import { shownColumnCount, type DisplayPrefs } from "./display";
import { NoMatchingCases } from "./empty-states";
import type { CaseInspectorState } from "./inspector/use-case-inspector";
import type { CaseRow, CompareModel, PairComparison, RunBundle } from "./model";

/** What the trace panel asks of the table. */
export interface ComparisonBodyHandle {
  /** Bring a case into view, below the label row, unless it is already wholly on screen. */
  scrollToCase: (row: CaseRow) => void;
}

/** Room held for case groups the window doesn't draw, so the table keeps its height. */
function Gap({ height, columns }: { height: number; columns: number }) {
  return (
    <tbody aria-hidden="true">
      <tr>
        <td colSpan={columns} className="!border-0 !p-0" style={{ height }} />
      </tr>
    </tbody>
  );
}

/**
 * The comparison table's body: one group of lines per case the search and filters pick, in
 * their order, each opening in the trace panel; or, when they pick none, one row across the
 * columns shown that says so and clears them.
 *
 * A comparison can hold a thousand cases a run, and a group draws a line per run, so only
 * the groups near the screen are drawn (`windowIndexes`), each measured once drawn, with
 * room held above and below for the rest. The case open in the trace panel (and, once it
 * closes, the case it showed last, so focus can go back to it) and the case holding focus
 * stay drawn wherever the table scrolls. Everything that counts the cases (the summary,
 * coverage, filters, sort, export) works on `rows`, not on what is drawn.
 */
export const ComparisonBody = React.forwardRef<
  ComparisonBodyHandle,
  {
    model: CompareModel;
    baseline: RunBundle;
    /** The cases to show, in order. */
    rows: readonly CaseRow[];
    /** Each candidate's comparison with the baseline, by candidate run id. */
    pairs: ReadonlyMap<string, PairComparison>;
    dotFor: (runId: string) => string;
    labelOf: (runId: string) => string;
    tagOf: (runId: string) => string;
    display: DisplayPrefs;
    /** Each case's way of opening in the trace panel. */
    rowProps: CaseInspectorState["rowProps"];
    /** The case open in the trace panel, if any. */
    openRow: CaseRow | null;
    /** The table's scroll area. */
    scrollRef: React.RefObject<HTMLDivElement | null>;
    /** What the empty row's button takes off (`clearLabel`). */
    clearLabel: string;
    onClear: () => void;
  }
>(function ComparisonBody(
  {
    model,
    baseline,
    rows,
    pairs,
    dotFor,
    labelOf,
    tagOf,
    display,
    rowProps,
    openRow,
    scrollRef,
    clearLabel,
    onClear,
  },
  ref,
) {
  const runs = model.runs.length;
  const columns = shownColumnCount(display, model.scorers);

  // Cases that stay drawn wherever the table scrolls, by `CaseRow.order`: the case the
  // trace panel shows or showed last, and the case holding focus.
  const [shownLast, setShownLast] = React.useState<number | null>(null);
  if (openRow && openRow.order !== shownLast) setShownLast(openRow.order);
  const [focused, setFocused] = React.useState<number | null>(null);
  const indexOf = React.useMemo(() => new Map(rows.map((r, i) => [r.order, i])), [rows]);
  const kept = [shownLast, focused].flatMap((order) => {
    const i = order === null ? undefined : indexOf.get(order);
    return i === undefined ? [] : [i];
  });

  // Where the cases start in the scroll area, under the label row and the summary, and the
  // label row's height, which covers the top of the scroll area; measured again whenever
  // the label row or the summary changes size.
  const firstGap = React.useRef<HTMLTableSectionElement>(null);
  const [offsets, setOffsets] = React.useState({ cases: 0, labels: 0 });
  const hasRows = rows.length > 0;
  React.useLayoutEffect(() => {
    const start = firstGap.current;
    const table = start?.closest("table");
    if (!start || !table) return;
    const measure = () => {
      const cases = start.offsetTop;
      const labels = table.tHead?.offsetHeight ?? 0;
      setOffsets((o) => (o.cases === cases && o.labels === labels ? o : { cases, labels }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (let above = start.previousElementSibling; above; above = above.previousElementSibling) {
      observer.observe(above);
    }
    return () => observer.disconnect();
  }, [hasRows]);

  const getItemKey = React.useCallback((i: number) => rows[i].key, [rows]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    // On the first mount the scroll area's ref isn't set yet when this body's layout effects
    // run (a parent's ref is set after its children's effects), so find it from the table.
    getScrollElement: () =>
      scrollRef.current ?? firstGap.current?.closest("table")?.parentElement ?? null,
    estimateSize: () => groupHeightEstimate(runs),
    getItemKey,
    overscan: overscanFor(runs),
    scrollMargin: offsets.cases,
    scrollPaddingStart: offsets.labels,
    rangeExtractor: (range: Range) => windowIndexes(range, kept),
  });

  // Focus anywhere in a case group (its tab stop, or a control in it) keeps the case drawn.
  React.useEffect(() => {
    const area = scrollRef.current;
    if (!area) return;
    const onFocusIn = (e: FocusEvent) => {
      const stop = (e.target as Element | null)
        ?.closest?.("tbody")
        ?.querySelector<HTMLElement>(":scope > tr[data-row]");
      if (stop) setFocused(Number(stop.dataset.row));
    };
    area.addEventListener("focusin", onFocusIn);
    return () => area.removeEventListener("focusin", onFocusIn);
  }, [scrollRef]);

  React.useImperativeHandle(
    ref,
    () => ({
      scrollToCase: (row) => {
        const index = indexOf.get(row.order);
        if (index === undefined) return;
        const area = scrollRef.current;
        const item = virtualizer.getVirtualItems().find((v) => v.index === index);
        if (area && item) {
          const top = area.scrollTop + offsets.labels;
          const bottom = area.scrollTop + area.clientHeight;
          if (item.start >= top && item.start + item.size <= bottom) return;
        }
        virtualizer.scrollToIndex(index, { align: "start" });
      },
    }),
    [indexOf, scrollRef, virtualizer, offsets.labels],
  );

  if (rows.length === 0) {
    return (
      <TBody>
        <tr>
          <td colSpan={columns}>
            <NoMatchingCases label={clearLabel} onClear={onClear} />
          </td>
        </tr>
      </TBody>
    );
  }

  // The drawn groups in table order, with room held before, between and after them. An
  // item's start counts from the top of the scroll area; the room counts from the cases'.
  const body: React.ReactNode[] = [];
  let drawnTo = 0;
  for (const item of virtualizer.getVirtualItems()) {
    const start = item.start - offsets.cases;
    if (start > drawnTo) {
      body.push(
        <Gap
          key={body.length === 0 ? "before" : `before-${item.index}`}
          height={start - drawnTo}
          columns={columns}
        />,
      );
    }
    const row = rows[item.index];
    body.push(
      <CaseGroup
        key={row.key}
        index={item.index}
        measureRef={virtualizer.measureElement}
        row={row}
        ordered={model.runs}
        baseline={baseline}
        pairs={pairs}
        dotFor={dotFor}
        labelOf={labelOf}
        tagOf={tagOf}
        scorers={model.scorers}
        display={display}
        {...rowProps(row)}
      />,
    );
    drawnTo = start + item.size;
  }
  const total = virtualizer.getTotalSize();
  if (total > drawnTo) body.push(<Gap key="after" height={total - drawnTo} columns={columns} />);

  return (
    <>
      {/* Marks where the cases start, under the label row and the summary. */}
      <tbody ref={firstGap} aria-hidden="true" />
      {body}
    </>
  );
});
