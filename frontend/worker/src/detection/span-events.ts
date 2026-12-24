/** The order a trace's spans start and end in, for reading each input and output in its place. */

import type { SpanLine } from "./span-line.js";

export interface TimedSpan {
  line: SpanLine;
  /** Epoch ms; NaN when the row has no usable time. */
  start: number;
  end: number;
}

/** A span's start or its end. */
export interface SpanEvent<T> {
  end: boolean;
  span: T;
}

/**
 * Every span's start and end, in time order, so a parent's end follows its
 * children's work. At the same instant, spans that end come before spans that
 * start, and a span's own start before its own end. When any span lacks a
 * time, the order is the span tree's instead.
 */
export function spanEvents<T extends TimedSpan>(spans: T[]): SpanEvent<T>[] {
  if (!spans.every((s) => Number.isFinite(s.start) && Number.isFinite(s.end)))
    return treeEvents(spans);
  const events: (SpanEvent<T> & { at: number; phase: number; order: number })[] = [];
  for (const span of spans) {
    const i = span.line.index;
    events.push({ at: span.start, phase: 1, order: 2 * i, end: false, span });
    if (span.end > span.start) events.push({ at: span.end, phase: 0, order: -i, end: true, span });
    else events.push({ at: span.start, phase: 1, order: 2 * i + 1, end: true, span });
  }
  return events.sort((x, y) => x.at - y.at || x.phase - y.phase || x.order - y.order);
}

/**
 * A span starts, its children run in start order, then it ends. A loop, not
 * recursion, so deep nesting can't overflow the stack. A span whose parent
 * chain loops back is read from where the walk first finds it.
 */
function treeEvents<T extends TimedSpan>(spans: T[]): SpanEvent<T>[] {
  const children = new Map<number, T[]>();
  const roots: T[] = [];
  for (const span of spans) {
    const { index, parent } = span.line;
    if (parent === undefined || parent === index) {
      roots.push(span);
      continue;
    }
    const siblings = children.get(parent);
    if (siblings) siblings.push(span);
    else children.set(parent, [span]);
  }

  const events: SpanEvent<T>[] = [];
  const visited = new Set<number>();
  const walk = (root: T) => {
    const stack: { span: T; childrenWalked: number }[] = [];
    const enter = (span: T) => {
      visited.add(span.line.index);
      events.push({ end: false, span });
      stack.push({ span, childrenWalked: 0 });
    };
    enter(root);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const next = children.get(top.span.line.index)?.[top.childrenWalked++];
      if (next === undefined) {
        stack.pop();
        events.push({ end: true, span: top.span });
      } else if (!visited.has(next.line.index)) {
        enter(next);
      }
    }
  };
  for (const root of roots) walk(root);
  for (const span of spans) if (!visited.has(span.line.index)) walk(span);
  return events;
}
