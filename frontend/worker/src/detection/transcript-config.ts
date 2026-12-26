/**
 * The switch that sends detector judges the trace transcript instead of the
 * span log, read from the environment on every call so a test sees the
 * current value. Read in one place, the detector-run processor: everything
 * past it sees only whether a transcript was built.
 */
import { isTruthyEnvValue } from "../scheduling/env-flag.js";

/** Off unless "true", "1", "yes" or "on". */
export function isDetectorTranscriptEnabled(
  value: string | undefined = process.env.DETECTOR_TRANSCRIPT_INPUT_ENABLED,
): boolean {
  return isTruthyEnvValue(value);
}
