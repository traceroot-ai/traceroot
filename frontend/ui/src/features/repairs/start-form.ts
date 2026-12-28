/**
 * The start form: what it is prefilled with from the trace, and how its fields
 * become a prepare request. Pure, so both are tested without rendering.
 */
import type { PrepareRepairAttemptRequest } from "@traceroot/core/repair-attempts";

export interface RepairSource {
  traceId: string;
  findingId: string | null;
  signalId: string | null;
}

/** What the trace offers to prefill: its repository, ref and input, as recorded. */
export interface RepairSeed {
  gitRepo: string | null;
  gitRef: string | null;
  input: string | null;
}

export interface StartForm {
  repository: string;
  branch: string;
  caseId: string;
  input: string;
  expected: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const REPOSITORY = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

/** `owner/name` from a recorded repository, or "" when it is not a GitHub one. */
export function repositoryFromGitRepo(gitRepo: string | null): string {
  if (!gitRepo) return "";
  const trimmed = gitRepo
    .trim()
    .replace(/^git@github\.com:/, "")
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//, "")
    .replace(/\.git$/, "")
    .replace(/\/$/, "");
  return REPOSITORY.test(trimmed) ? trimmed : "";
}

export function startFormFromSeed(source: RepairSource, seed: RepairSeed | undefined): StartForm {
  const ref = seed?.gitRef?.trim() ?? "";
  // A recorded commit is not a branch; the start check reads a branch's head.
  const branch = ref && !/^[0-9a-f]{40}$/.test(ref) ? ref.replace(/^refs\/heads\//, "") : "main";
  const caseBase = `${source.findingId ? "finding" : "trace"}-${source.findingId ?? source.traceId}`
    .replace(/[^A-Za-z0-9._:-]/g, "-")
    .slice(0, 128);
  let input = "";
  if (seed?.input) {
    try {
      input = JSON.stringify(JSON.parse(seed.input), null, 2);
    } catch {
      input = JSON.stringify(seed.input);
    }
  }
  return {
    repository: repositoryFromGitRepo(seed?.gitRepo ?? null),
    branch,
    caseId: ID.test(caseBase) ? caseBase : "original-case",
    input,
    expected: "",
  };
}

export type StartFormErrors = Partial<Record<keyof StartForm, string>>;

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

const isEmptyContainer = (value: unknown) =>
  (Array.isArray(value) && value.length === 0) ||
  (value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0);

/** The prepare request the form describes, or what is wrong with each field. */
export function prepareRequestFromForm(
  source: RepairSource,
  form: StartForm,
): { ok: true; request: PrepareRepairAttemptRequest } | { ok: false; errors: StartFormErrors } {
  const errors: StartFormErrors = {};
  const repo = REPOSITORY.exec(form.repository.trim());
  if (!repo) errors.repository = "Name a GitHub repository as owner/name.";
  const branch = form.branch.trim();
  if (!branch || /\s/.test(branch)) errors.branch = "Name the branch the change is made against.";
  const caseId = form.caseId.trim();
  if (!ID.test(caseId) || caseId.length > 128) {
    errors.caseId =
      "Use letters, digits and . _ : - (128 at most), starting with a letter or digit.";
  }
  const input = parseJson(form.input);
  if (!input.ok) errors.input = "The input must be JSON.";
  const expected = parseJson(form.expected);
  if (!expected.ok) errors.expected = "The expected value must be JSON.";
  else if (isEmptyContainer(expected.value)) {
    errors.expected = "The expected value must not be an empty object or array.";
  }
  if (Object.keys(errors).length > 0 || !repo || !input.ok || !expected.ok) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    request: {
      source: {
        traceId: source.traceId,
        spanId: null,
        findingId: source.findingId,
        signalId: source.signalId,
      },
      repository: { owner: repo[1], name: repo[2], baseRef: branch },
      originalCase: {
        id: caseId,
        input: input.value as never,
        expected: expected.value as never,
      },
    },
  };
}
