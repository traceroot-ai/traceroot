import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real builder, spied on, so a test can count builds or make one fail.
vi.mock("../trace-transcript.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../trace-transcript.js")>();
  return { ...actual, buildTraceTranscript: vi.fn(actual.buildTraceTranscript) };
});

import { buildJevState } from "../jev-state.js";
import { buildJudgeInput, JUDGE_INPUT_FORMAT_NOTE } from "../judge-input.js";
import { createJudgeTrace, isDetectorTranscriptEnabled } from "../judge-trace.js";
import { buildTraceTranscript } from "../trace-transcript.js";
import { JUDGE_TRANSCRIPT_FORMAT_NOTE } from "../transcript-judge-input.js";

const mockBuildTranscript = vi.mocked(buildTraceTranscript);
const FAKE_KEY = "sk-test-0000-not-a-real-key";

const user = { role: "user", content: "Deploy it" };
const call = {
  role: "assistant",
  content: "",
  tool_calls: [
    {
      id: "c1",
      type: "function",
      function: { name: "deploy", arguments: JSON.stringify({ api_key: FAKE_KEY }) },
    },
  ],
};
const llm = (id: string, minute: number, input: unknown[], output: unknown) =>
  JSON.stringify({
    trace_id: "t-1",
    span_id: id,
    name: "chat",
    span_kind: "LLM",
    status: "OK",
    span_start_time: `2026-10-20T09:0${minute}:00`,
    input: JSON.stringify(input),
    output: JSON.stringify(output),
  });
/** Two model calls, the second replaying the first. */
const CHAT = [
  llm("s1", 1, [user], call),
  llm("s2", 2, [user, call, { role: "user", content: "Thanks" }], {
    role: "assistant",
    content: "Welcome.",
  }),
].join("\n");
const NO_MESSAGES = JSON.stringify({
  trace_id: "t-1",
  span_id: "s1",
  name: "tool.fetch",
  span_kind: "TOOL",
  input: JSON.stringify({ apiKey: FAKE_KEY, city: "Paris" }),
});

const log = vi.spyOn(console, "log");
const warn = vi.spyOn(console, "warn");
const error = vi.spyOn(console, "error");

beforeEach(() => {
  mockBuildTranscript.mockClear();
  for (const spy of [log, warn, error]) spy.mockReset().mockImplementation(() => {});
});

/** The parts a judge is sent are those built straight from the spans. */
function expectSpansMode(trace: ReturnType<typeof createJudgeTrace>, spansJsonl: string) {
  expect(trace.judgeInput()).toEqual(buildJudgeInput("t-1", spansJsonl));
  expect(trace.judgeInput().formatNote).toBe(JUDGE_INPUT_FORMAT_NOTE);
  expect(trace.decisionState()).toEqual(buildJevState(spansJsonl));
  expect(trace.redactedPreview()).toEqual(buildJevState(spansJsonl, { redact: true }));
}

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

describe("createJudgeTrace", () => {
  it.each([undefined, {}, { transcript: false }])("reads the spans with options %o", (opts) => {
    expectSpansMode(createJudgeTrace("t-1", CHAT, opts), CHAT);
    expect(mockBuildTranscript).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("reads the transcript when it is on", () => {
    const trace = createJudgeTrace("t-1", CHAT, { transcript: true });

    const input = trace.judgeInput();
    expect(input.formatNote).toBe(JUDGE_TRANSCRIPT_FORMAT_NOTE);
    expect(input.text.split("Deploy it")).toHaveLength(2);
    expect(input.stats).toMatchObject({ input_mode: "transcript", raw_chars: CHAT.length });
    expect(trace.decisionState().stats.transcript_input).toBe(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("builds nothing until a part is read, then builds each part once", () => {
    const trace = createJudgeTrace("t-1", CHAT, { transcript: true });
    expect(mockBuildTranscript).not.toHaveBeenCalled();

    expect(trace.judgeInput()).toBe(trace.judgeInput());
    expect(trace.decisionState()).toBe(trace.decisionState());
    expect(mockBuildTranscript.mock.calls).toEqual([[CHAT]]);

    expect(trace.redactedPreview()).toBe(trace.redactedPreview());
    expect(mockBuildTranscript.mock.calls).toEqual([[CHAT], [CHAT, { redact: true }]]);
  });

  it("falls back to the spans when the trace has no messages, logging it once", () => {
    const trace = createJudgeTrace("t-1", NO_MESSAGES, { transcript: true });

    expectSpansMode(trace, NO_MESSAGES);
    expect(JSON.stringify(trace.redactedPreview())).not.toContain(FAKE_KEY);
    expect(mockBuildTranscript).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual([
      ["[Detector] transcript fallback to spans trace=t-1 reason=no_messages"],
    ]);
    expect(error).not.toHaveBeenCalled();
  });

  it("falls back to the spans when the build throws, logging the error once", () => {
    const failure = new Error("bad trace");
    mockBuildTranscript.mockImplementationOnce(() => {
      throw failure;
    });
    const trace = createJudgeTrace("t-1", CHAT, { transcript: true });

    expectSpansMode(trace, CHAT);
    expect(mockBuildTranscript).toHaveBeenCalledTimes(1);
    expect(error.mock.calls).toEqual([
      ["[Detector] transcript fallback to spans trace=t-1 reason=build_failed", failure],
    ]);
    expect(log).not.toHaveBeenCalled();
  });

  it("redacts a credential in the transcript preview and keeps it in the state", () => {
    const trace = createJudgeTrace("t-1", CHAT, { transcript: true });

    expect(JSON.stringify(trace.decisionState().state)).toContain(FAKE_KEY);
    const preview = trace.redactedPreview();
    expect(preview?.stats.transcript_input).toBe(1);
    expect(JSON.stringify(preview)).toContain("deploy");
    expect(JSON.stringify(preview)).not.toContain(FAKE_KEY);
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("bad redaction");
      },
    ],
    ["finds no messages", () => null],
  ])("has no preview, in either mode, when the redacted build %s", (_, build) => {
    const trace = createJudgeTrace("t-1", CHAT, { transcript: true });
    trace.decisionState();
    mockBuildTranscript.mockImplementationOnce(build);

    expect(trace.redactedPreview()).toBeNull();
    expect(trace.redactedPreview()).toBeNull();
    expect(mockBuildTranscript).toHaveBeenCalledTimes(2);
    expect(trace.decisionState().stats.transcript_input).toBe(1);
  });

  it.each([false, true])(
    "throws for a state over its budget, with no preview (transcript: %s)",
    (transcript) => {
      // A span's name is never cut.
      const spansJsonl = JSON.stringify({
        trace_id: "t-1",
        span_id: "s1",
        name: "n".repeat(70_000),
        span_kind: "LLM",
        input: JSON.stringify([user]),
      });
      const trace = createJudgeTrace("t-1", spansJsonl, { transcript });

      expect(() => trace.decisionState()).toThrow(/does not fit the 60000-char budget/);
      expect(trace.redactedPreview()).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
    },
  );
});
