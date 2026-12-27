"use client";

import * as React from "react";
import { Table, TBody, THead, TR, TRHead, Td, Th } from "@/components/ui/table";
import type { ResultComparison, ScorerCellComparison } from "@/lib/eval/comparison";
import { cn } from "@/lib/utils";
import type { ResultRow } from "../../types";
import { Delta, Dot, ERROR_MARK } from "../cells";
import {
  CELL_STATE_LABEL,
  NOT_LOADED,
  cellDelta,
  cellPolicy,
  isCompared,
  scoreRowsOf,
  scorerCellState,
} from "../cell-state";
import { formatMetricChange } from "../metric-format";
import type { ScorerColumn } from "../model";
import { formatScore, MismatchMarker } from "../score-cell";

interface ScoreSide {
  result: ResultRow | undefined;
  heading: string;
  dot: string;
  /** The page's result limit cut the run off, so a result it has may not be loaded. */
  notLoaded?: boolean;
}

/** One run's score for the case: the value the comparison read (or why there is none),
 *  then the scorer's explanation and its error, in full. */
function SideScore({ side, column }: { side: ScoreSide; column: ScorerColumn }) {
  const { result, notLoaded } = side;
  const state = scorerCellState(result, column.name);
  // The row the comparison read, so the explanation never belongs to another version.
  const score = result && scoreRowsOf(result).get(column.name);
  // A task error is the output's story, told once beside it, not under every scorer.
  const error = state.kind === "scorer_error" ? state.message : (score?.error ?? null);
  return (
    <div className="space-y-1">
      {state.kind === "value" ? (
        <p className="tabular-nums">{formatScore(state.value, column)}</p>
      ) : "message" in state ? (
        // A task or scorer error, marked as on the table's lines; a scorer's message follows.
        <p>
          <span className={ERROR_MARK}>{CELL_STATE_LABEL[state.kind]}</span>
        </p>
      ) : (
        <p className="text-muted-foreground">
          {state.kind === "no_result" && notLoaded ? NOT_LOADED : CELL_STATE_LABEL[state.kind]}
        </p>
      )}
      {score?.explanation && (
        <p className="whitespace-pre-wrap break-words text-muted-foreground">{score.explanation}</p>
      )}
      {error && <p className="whitespace-pre-wrap break-words text-destructive">{error}</p>}
    </div>
  );
}

/** The change the comparison found for the pair, or why it compared nothing. */
function ScoreChange({
  cell,
  column,
}: {
  cell: ScorerCellComparison | undefined;
  column: ScorerColumn;
}) {
  if (cell?.reason === "version_mismatch" || cell?.reason === "type_mismatch") {
    return <MismatchMarker reason={cell.reason} />;
  }
  if (!isCompared(cell)) return <span className="text-muted-foreground">—</span>;
  // Whether it changed is the comparison's to say, as the summary's counts and the filters
  // read it, so a change too small for the column's unit still reads as one ("+<0.1 pp").
  if (cell?.classification === "unchanged") {
    return <span className="text-muted-foreground">No change</span>;
  }
  // A categorical scorer's values are labels: they changed, by no amount. Read as the pair
  // compared them, as the table and its summary do.
  const { categorical, direction } = cellPolicy(cell, column);
  const delta = categorical ? null : cellDelta(cell);
  if (!delta) return <span className="text-muted-foreground">Changed</span>;
  return (
    <Delta value={delta} text={formatMetricChange(delta, column.format)} direction={direction} />
  );
}

// The table fills a box like the ones above it, its text on their inner edge rather than
// on the page table's wider gutter.
const FIRST = "!pl-2.5";
const LAST = "!pr-2.5";

/** Every scorer's value on both runs of the pair, with the change between them. */
export function ScoresTable({
  scorers,
  baseline,
  candidate,
  comparison,
}: {
  scorers: readonly ScorerColumn[];
  baseline: ScoreSide;
  candidate: ScoreSide;
  /** The pair's comparison of this case. */
  comparison: ResultComparison | null;
}) {
  return (
    <div className="overflow-x-auto">
      <Table>
        <THead>
          <TRHead>
            <Th className={cn("w-[160px]", FIRST)}>Scorer</Th>
            {[baseline, candidate].map((side) => (
              <Th key={side.heading}>
                <span className="flex items-center gap-1.5">
                  <Dot color={side.dot} />
                  {side.heading}
                </span>
              </Th>
            ))}
            <Th className={cn("w-[130px] text-right", LAST)}>Change</Th>
          </TRHead>
        </THead>
        <TBody>
          {scorers.map((column) => (
            <TR key={column.name}>
              <Td className={cn("whitespace-normal break-words align-top", FIRST)}>
                {column.name}
              </Td>
              <Td className="whitespace-normal align-top">
                <SideScore side={baseline} column={column} />
              </Td>
              <Td className="whitespace-normal align-top">
                <SideScore side={candidate} column={column} />
              </Td>
              <Td className={cn("text-right align-top tabular-nums", LAST)}>
                <ScoreChange
                  cell={comparison?.scorerCells.find((c) => c.scorerName === column.name)}
                  column={column}
                />
              </Td>
            </TR>
          ))}
        </TBody>
      </Table>
    </div>
  );
}
