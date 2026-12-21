import { afterEach, describe, expect, it, vi } from "vitest";
import { isDetectorTranscriptEnabled } from "../transcript-config.js";

describe("isDetectorTranscriptEnabled", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is off when unset or not truthy", () => {
    vi.stubEnv("DETECTOR_TRANSCRIPT_INPUT_ENABLED", undefined);
    expect(isDetectorTranscriptEnabled()).toBe(false);
    for (const value of ["", "false", "0", "no", "off", "maybe"])
      expect(isDetectorTranscriptEnabled(value)).toBe(false);
  });

  it("reads the environment on every call", () => {
    vi.stubEnv("DETECTOR_TRANSCRIPT_INPUT_ENABLED", "true");
    expect(isDetectorTranscriptEnabled()).toBe(true);
    vi.stubEnv("DETECTOR_TRANSCRIPT_INPUT_ENABLED", "off");
    expect(isDetectorTranscriptEnabled()).toBe(false);
    for (const value of ["1", "yes", "on", "TRUE"])
      expect(isDetectorTranscriptEnabled(value)).toBe(true);
  });
});
