/** What the trace panel compares the candidate's output with. */
export type OutputMode = "vs_baseline" | "vs_expected";

export const OUTPUT_MODES: { value: OutputMode; label: string }[] = [
  { value: "vs_baseline", label: "Candidate vs baseline" },
  { value: "vs_expected", label: "Candidate vs expected" },
];
