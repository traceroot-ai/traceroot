/**
 * What the detectors of one trace read. A trace is shown to its judges either
 * as its spans or as its conversation (trace-transcript.ts); that is decided
 * here, once per trace, and nothing that takes a JudgeTrace needs to know.
 */

import { isTruthyEnvValue } from "../scheduling/env-flag.js";
import { buildJevState, type JevState } from "./jev-state.js";
import { buildJudgeInput, JUDGE_INPUT_BUDGET_CHARS, type JudgeInput } from "./judge-input.js";
import { buildTraceTranscript, type TraceTranscript } from "./trace-transcript.js";
import { buildTranscriptJudgeInput } from "./transcript-judge-input.js";
import { buildTranscriptState } from "./transcript-state.js";

/** What the detectors of one trace read. Each part is built on first use and shared. */
export interface JudgeTrace {
  readonly traceId: string;
  judgeInput(): JudgeInput;
  /** Throws when the state cannot fit its budget. */
  decisionState(): JevState;
  /** The decision state, redacted, for a self-trace to record; null when it can't be built. */
  redactedPreview(): JevState | null;
}

/** Whether judges read a trace as its conversation. Off unless set to a truthy value. */
export function isDetectorTranscriptEnabled(
  value: string | undefined = process.env.DETECTOR_TRANSCRIPT_INPUT_ENABLED,
): boolean {
  return isTruthyEnvValue(value);
}

/** Runs `build` on the first call and returns its result from then on. A throw is not kept. */
function lazy<T>(build: () => T): () => T {
  let built: { value: T } | undefined;
  return () => (built ??= { value: build() }).value;
}

/** The parts of a JudgeTrace in one mode, built on every call. */
interface Builders {
  judgeInput(): JudgeInput;
  decisionState(): JevState;
  redactedState(): JevState | null;
}

function spansBuilders(traceId: string, spansJsonl: string): Builders {
  return {
    judgeInput: () => buildJudgeInput(traceId, spansJsonl),
    decisionState: () => buildJevState(spansJsonl),
    redactedState: () => buildJevState(spansJsonl, { redact: true }),
  };
}

/** Null, with the reason logged, when the trace has no transcript to show. */
function transcriptBuilders(traceId: string, spansJsonl: string): Builders | null {
  const fallback = `[Detector] transcript fallback to spans trace=${traceId}`;
  let transcript: TraceTranscript | null;
  try {
    transcript = buildTraceTranscript(spansJsonl);
  } catch (err) {
    console.error(`${fallback} reason=build_failed`, err);
    return null;
  }
  if (!transcript) {
    console.log(`${fallback} reason=no_messages`);
    return null;
  }
  const shared = transcript;
  return {
    judgeInput: () =>
      buildTranscriptJudgeInput(traceId, shared, {
        budgetChars: JUDGE_INPUT_BUDGET_CHARS,
        rawChars: spansJsonl.length,
      }),
    decisionState: () => buildTranscriptState(shared),
    // Built again from the spans: redaction needs each row while it is still structured.
    redactedState: () => {
      const redacted = buildTraceTranscript(spansJsonl, { redact: true });
      return redacted && buildTranscriptState(redacted);
    },
  };
}

export function createJudgeTrace(
  traceId: string,
  spansJsonl: string,
  opts?: { transcript?: boolean },
): JudgeTrace {
  const builders = lazy(
    () =>
      (opts?.transcript ? transcriptBuilders(traceId, spansJsonl) : null) ??
      spansBuilders(traceId, spansJsonl),
  );
  return {
    traceId,
    judgeInput: lazy(() => builders().judgeInput()),
    decisionState: lazy(() => builders().decisionState()),
    redactedPreview: lazy(() => {
      // Redaction can lengthen a value, so a state right at the budget may not
      // fit twice. A preview is not worth failing the run for.
      try {
        return builders().redactedState();
      } catch (err) {
        console.warn(`[Detector] No redacted preview for trace ${traceId}:`, err);
        return null;
      }
    }),
  };
}
