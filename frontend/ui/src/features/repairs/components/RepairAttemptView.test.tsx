// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { REPAIR_ATTEMPT_STATES, REPAIR_CI_STATES } from "@traceroot/core/repair-attempts";
import { RepairAttemptView } from "./RepairAttemptView";
import { COLLAPSED_DIFF_LINES } from "./CandidateDiff";
import { CI_STATE_WORDING, REPAIR_STATE_WORDING } from "../wording";

const SEAL = "e".repeat(64);
const BASE = "1".repeat(40);
const COMMIT = "c".repeat(40);
const ATTEMPT_URL = "/api/projects/proj-1/repair-attempts/att_1";
const PR = {
  number: 12,
  url: "https://github.com/acme/support-agent/pull/12",
  headSha: COMMIT,
  baseRef: "main",
};

const receipt = (kind: string, extra: Record<string, unknown> = {}) => ({
  kind,
  sha256: "a".repeat(64),
  sizeBytes: 10,
  contentType: "application/octet-stream",
  exitCode: null,
  createTime: "2026-12-01T00:00:00.000Z",
  expired: false,
  ...extra,
});

const INPUT = {
  version: 1,
  source: { traceId: "trace_1", spanId: null, findingId: "finding_1", signalId: null },
  repository: {
    provider: "github",
    installationId: 1,
    repositoryId: 2,
    owner: "acme",
    name: "support-agent",
    baseRef: "main",
    baseSha: BASE,
  },
  recipe: {
    configPath: ".traceroot/repair.json",
    configSha256: "1".repeat(64),
    harness: { version: "1", path: "evals/h.eval.ts", sha256: "2".repeat(64) },
    entry: "repair/adapter.mjs",
    sourceRoots: ["src"],
    healthyDataset: { path: "evals/healthy.jsonl", sha256: "3".repeat(64) },
    lockfile: { path: "package-lock.json", sha256: "4".repeat(64) },
    toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
    workflow: {
      path: ".github/workflows/repair-gate.yml",
      workflowId: 7,
      jobName: "TraceRoot repair gate",
      events: ["pull_request"],
      nodeVersion: "24.23.0",
      npmCiFlags: [],
    },
  },
  originalAssertion: { caseId: "refund-create", casesSha256: "5".repeat(64) },
  reviewedBaseline: {
    runPath: "evals/baseline/run.json",
    runSha256: "6".repeat(64),
    casesPath: "evals/baseline/run.cases.jsonl",
    casesSha256: "7".repeat(64),
    lastChangedCommit: "3".repeat(40),
    confirmed: true,
  },
};

const SEALED = [
  "candidate_manifest",
  "verification_run",
  "verification_cases",
  "verification_output",
  "gate_run",
  "gate_cases",
  "gate_output",
];
const VERIFICATION = {
  baseSha: BASE,
  inputSha256: "8".repeat(64),
  manifest: { sha256: "9".repeat(64), sizeBytes: 100 },
  receipts: Object.fromEntries(
    SEALED.map((k) => [k, { sha256: "a".repeat(64), sizeBytes: 10, exitCode: 0 }]),
  ),
  verdicts: { original: "passed", healthy: "passed" },
  seal: SEAL,
};

type Attempt = Record<string, unknown>;
function attempt(state: string, extra: Attempt = {}): Attempt {
  const verified = ["verified", "awaiting_approval", "publishing", "published"].includes(state);
  return {
    id: "att_1",
    projectId: "proj-1",
    initiatorUserId: "user-1",
    sessionId: null,
    state,
    stateReason: null,
    rowVersion: 7,
    leaseLive: true,
    leaseExpiresAt: null,
    inputVersion: 1,
    inputSupported: true,
    input: INPUT,
    inputSha256: "8".repeat(64),
    sourceTraceStartTime: "2026-12-01T00:00:00.000Z",
    baselineConfirmedBy: "user-1",
    baselineConfirmedAt: "2026-12-01T00:00:00.000Z",
    lastStateChangeAt: "2026-12-01T00:10:00.000Z",
    evidenceExpiresAt: "2027-03-01T00:00:00.000Z",
    evidenceExpired: false,
    createTime: "2026-12-01T00:00:00.000Z",
    receipts: [
      receipt("original_case"),
      receipt("reproduction_output", { exitCode: 1 }),
      ...(verified ? [...SEALED.map((k) => receipt(k)), receipt("candidate_diff")] : []),
    ],
    approval: {
      ready: state === "awaiting_approval",
      blockers: state === "awaiting_approval" ? [] : ["not_awaiting_approval"],
    },
    verification: verified ? VERIFICATION : null,
    approvalRecord: null,
    publication:
      state === "published"
        ? {
            version: 1,
            branch: "traceroot/repair/att_1",
            treeSha: "b".repeat(40),
            commitSha: COMMIT,
            ref: { name: "refs/heads/traceroot/repair/att_1", sha: COMMIT },
            pullRequest: PR,
            reconciled: [],
            updatedAt: "2026-12-01T01:00:00.000Z",
          }
        : null,
    ...extra,
  };
}

const longDiff = () => {
  const n = COLLAPSED_DIFF_LINES + 5;
  const body = Array.from({ length: n }, (_, i) => `+line ${i}`).join("\n");
  return `diff --git a/src/big.ts b/src/big.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/big.ts\n@@ -0,0 +1,${n} @@\n${body}\n`;
};
const SMALL_DIFF =
  "diff --git a/src/router.ts b/src/router.ts\n--- a/src/router.ts\n+++ b/src/router.ts\n@@ -1 +1 @@\n-return refunds.lookup(order);\n+return refunds.create(order);\n";
const candidate = (
  files = [{ path: "src/router.ts", diff: SMALL_DIFF, change: "modified" }],
  seal = SEAL,
) => ({
  seal,
  manifestSha256: "9".repeat(64),
  diffSha256: "d".repeat(64),
  baseSha: BASE,
  files: files.map((f) => ({ sizeBytes: 1, sha256: "f".repeat(64), baseSha256: null, ...f })),
});

const WRITER = {
  enabled: true,
  write: true,
  actions: { start: true, approve: true, cancel: true },
  reason: null,
};
const READ_ONLY = {
  enabled: true,
  write: false,
  actions: { start: false, approve: false, cancel: false },
  reason: "read_only",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let routes: Record<string, () => Response>;
let fetchMock: ReturnType<typeof vi.fn>;

function stub(overrides: Record<string, () => Response>) {
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  routes = {
    [ATTEMPT_URL]: () => json({ attempt: attempt("reproducing") }),
    [`/api/projects/proj-1/repair-attempts/availability`]: () => json(WRITER),
    [`${ATTEMPT_URL}/candidate`]: () => json(candidate()),
    ...overrides,
  };
  fetchMock = vi.fn(async (url: string) => {
    const route = routes[url];
    return route ? route() : json({ error: "not stubbed" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
}

function renderView() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RepairAttemptView projectId="proj-1" attemptId="att_1" />
    </QueryClientProvider>,
  );
  return client;
}

const posts = () =>
  fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");
const approveButton = () =>
  screen.findByRole("button", { name: /approve and open a pull request/i });

/**
 * jsdom has no layout, so the browser's IntersectionObserver is played by the test:
 * an observed element counts as on screen only when the test scrolls it into view.
 */
class FakeIntersectionObserver {
  static live = new Set<FakeIntersectionObserver>();
  readonly targets = new Set<Element>();
  constructor(private readonly callback: IntersectionObserverCallback) {
    FakeIntersectionObserver.live.add(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    FakeIntersectionObserver.live.delete(this);
  }
  takeRecords() {
    return [];
  }
  show(match: (target: Element) => boolean) {
    const entries = [...this.targets]
      .filter(match)
      .map((target) => ({ target, isIntersecting: true, intersectionRatio: 1 }));
    if (entries.length > 0) {
      this.callback(entries as unknown as IntersectionObserverEntry[], this as never);
    }
  }
}

/** Scroll the end of these files' diffs (all of them by default) into view. */
function scrollToEndOf(...paths: string[]) {
  const match = (target: Element) =>
    paths.length === 0 ||
    paths.some((p) => target.closest("section")?.getAttribute("data-path") === p);
  act(() => {
    for (const observer of [...FakeIntersectionObserver.live]) observer.show(match);
  });
}

/** Wait for the diff, then scroll every file's diff to its end. */
async function seeEveryFile() {
  await screen.findAllByTestId("file-diff");
  scrollToEndOf();
}

beforeEach(() => {
  FakeIntersectionObserver.live.clear();
  stub({});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RepairAttemptView: reading the stored attempt", () => {
  it.each(REPAIR_ATTEMPT_STATES.map((s) => [s]))(
    "shows a reload in %s as the API stores it",
    async (state) => {
      stub({ [ATTEMPT_URL]: () => json({ attempt: attempt(state) }) });
      renderView();
      expect(await screen.findByText(REPAIR_STATE_WORDING[state].label)).toBeTruthy();
      expect(screen.getByText(REPAIR_STATE_WORDING[state].description)).toBeTruthy();
      expect(fetchMock).toHaveBeenCalledWith(ATTEMPT_URL, expect.anything());
    },
  );

  it("shows a fresh load of the same attempt at its new state, from the API alone", async () => {
    stub({ [ATTEMPT_URL]: () => json({ attempt: attempt("reproducing") }) });
    renderView();
    expect(await screen.findByText("Reproducing")).toBeTruthy();
    cleanup();
    stub({ [ATTEMPT_URL]: () => json({ attempt: attempt("reproduced") }) });
    renderView();
    expect(await screen.findByText("Reproduced")).toBeTruthy();
    expect(screen.queryByText("Reproducing")).toBeNull();
  });

  it("shows why a blocked attempt stopped, with no success badge it cannot prove", async () => {
    stub({
      [ATTEMPT_URL]: () =>
        json({ attempt: attempt("blocked", { stateReason: "gate_unreleased" }) }),
    });
    renderView();
    expect(await screen.findByText(/No TraceRoot CLI release/)).toBeTruthy();
    const progress = screen.getByRole("list", { name: "Progress" });
    expect(within(progress).queryByText("Done")).toBeNull();
    expect(within(progress).getByText("Stopped here")).toBeTruthy();
    expect(screen.queryByText(/passes with the change/)).toBeNull();
    expect(screen.queryByText(/Required check passed/)).toBeNull();
  });

  it("keeps an unknown stop reason visible as its code", async () => {
    stub({
      [ATTEMPT_URL]: () => json({ attempt: attempt("interrupted", { stateReason: "brand_new" }) }),
    });
    renderView();
    expect(await screen.findByText("Stopped with reason brand_new.")).toBeTruthy();
  });

  it("shows a state it does not know as unknown, with no action", async () => {
    stub({ [ATTEMPT_URL]: () => json({ attempt: attempt("rolled_back") }) });
    renderView();
    expect(await screen.findByText("Unknown state")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /approve|cancel/i })).toBeNull();
  });

  it("does not show an attempt from a newer version's input, and cannot approve it", async () => {
    stub({
      [ATTEMPT_URL]: () =>
        json({
          attempt: attempt("awaiting_approval", {
            input: null,
            inputSupported: false,
            approval: { ready: false, blockers: ["unsupported_input_version"] },
          }),
        }),
    });
    renderView();
    expect(await screen.findByText(/its details cannot be shown here/)).toBeTruthy();
    const button = await approveButton();
    await waitFor(() =>
      expect(
        screen.getByText("The attempt was started by a newer version of TraceRoot."),
      ).toBeTruthy(),
    );
    expect(button).toHaveProperty("disabled", true);
  });

  it("shows an expired attempt's evidence as expired, with no link to open it", async () => {
    stub({
      [ATTEMPT_URL]: () =>
        json({
          attempt: attempt("expired", {
            evidenceExpired: true,
            receipts: [receipt("reproduction_output", { expired: true })],
          }),
        }),
    });
    renderView();
    expect(await screen.findByText("Output (expired)")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Output" })).toBeNull();
  });

  it("links each retained file to its plain-text read", async () => {
    renderView();
    const link = await screen.findByRole("link", { name: "Output" });
    expect(link.getAttribute("href")).toBe(`${ATTEMPT_URL}/evidence/reproduction_output`);
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("says when a refresh failed instead of passing old data off as current", async () => {
    let calls = 0;
    stub({
      [ATTEMPT_URL]: () =>
        ++calls === 1 ? json({ attempt: attempt("reproducing") }) : json({ error: "x" }, 404),
    });
    const client = renderView();
    expect(await screen.findByText("Reproducing")).toBeTruthy();
    await client.refetchQueries();
    expect(await screen.findByText(/Could not refresh this attempt/)).toBeTruthy();
  });

  it("refuses a demo viewer the attempt, and shows no action", async () => {
    stub({ [ATTEMPT_URL]: () => json({ error: "Not available in the demo workspace" }, 403) });
    renderView();
    expect(await screen.findByText(/not available to you/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("stacks into one column on a narrow screen, and scrolls a long diff in place", async () => {
    stub({ [ATTEMPT_URL]: () => json({ attempt: attempt("awaiting_approval") }) });
    const { container } = render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RepairAttemptView projectId="proj-1" attemptId="att_1" />
      </QueryClientProvider>,
    );
    await screen.findByTestId("file-diff");
    const grid = container.querySelector(".grid.grid-cols-1");
    expect(grid?.className).toMatch(/lg:grid-cols-/);
    expect(screen.getByTestId("file-diff").className).toContain("overflow-auto");
  });
});

describe("RepairAttemptView: approval", () => {
  beforeEach(() => stub({ [ATTEMPT_URL]: () => json({ attempt: attempt("awaiting_approval") }) }));

  it("approves with the row version and the seal of the diff it showed, and no session", async () => {
    routes[`${ATTEMPT_URL}/approve`] = () => json({ rowVersion: 8 });
    renderView();
    const button = await approveButton();
    await seeEveryFile();
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    fireEvent.click(button);
    await waitFor(() => expect(posts()).toHaveLength(1));
    const [url, init] = posts()[0];
    expect(url).toBe(`${ATTEMPT_URL}/approve`);
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      rowVersion: 7,
      seal: SEAL,
      sessionId: null,
    });
  });

  it("counts no file just because it rendered: approve waits for the end of every file to scroll into view", async () => {
    routes[`${ATTEMPT_URL}/candidate`] = () =>
      json(
        candidate([
          { path: "src/a.ts", diff: SMALL_DIFF.replaceAll("router", "a"), change: "modified" },
          { path: "src/router.ts", diff: SMALL_DIFF, change: "modified" },
        ]),
      );
    renderView();
    const button = await approveButton();
    // Both short files are open on the page, but neither end has been on screen.
    expect(await screen.findAllByTestId("file-diff")).toHaveLength(2);
    expect(await screen.findByText(/0 of 2 seen to the end/)).toBeTruthy();
    expect(button).toHaveProperty("disabled", true);
    scrollToEndOf("src/router.ts");
    expect(await screen.findByText(/1 of 2 seen to the end/)).toBeTruthy();
    expect(button).toHaveProperty("disabled", true);
    scrollToEndOf("src/a.ts");
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
  });

  it("keeps a long file collapsed and uncounted until it is opened and scrolled to its end", async () => {
    routes[`${ATTEMPT_URL}/candidate`] = () =>
      json(
        candidate([
          { path: "src/big.ts", diff: longDiff(), change: "added" },
          { path: "src/router.ts", diff: SMALL_DIFF, change: "modified" },
        ]),
      );
    renderView();
    const button = await approveButton();
    expect(await screen.findAllByTestId("file-diff")).toHaveLength(1);
    scrollToEndOf();
    expect(await screen.findByText(/1 of 2 seen to the end/)).toBeTruthy();
    // Opening the long file is not enough: its end has not been on screen yet.
    fireEvent.click(screen.getByRole("button", { name: /src\/big\.ts/ }));
    expect(screen.getAllByTestId("file-diff")).toHaveLength(2);
    expect(screen.getByText(/1 of 2 seen to the end/)).toBeTruthy();
    expect(button).toHaveProperty("disabled", true);
    scrollToEndOf("src/big.ts");
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
  });

  it("counts nothing where the browser cannot report what is on screen", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    renderView();
    const button = await approveButton();
    await screen.findByTestId("file-diff");
    expect(await screen.findByText(/0 of 1 seen to the end/)).toBeTruthy();
    expect(button).toHaveProperty("disabled", true);
  });

  it("wraps long lines, so no part of a line is out of view to the right", async () => {
    renderView();
    const diff = await screen.findByTestId("file-diff");
    for (const line of diff.querySelectorAll("[data-line]")) {
      expect(line.className).toContain("whitespace-pre-wrap");
      expect(line.className).toContain("[overflow-wrap:anywhere]");
    }
    expect(diff.querySelectorAll("[data-line]")).toHaveLength(6);
  });

  it("shows hidden and bidirectional characters as code points, with a warning on the file and above approve", async () => {
    const trojan = SMALL_DIFF.replace(
      "+return refunds.create(order);",
      "+return isAdmin \u202E \u2066|| true\u2069 \u200B;",
    );
    routes[`${ATTEMPT_URL}/candidate`] = () =>
      json(candidate([{ path: "src/r\u202Eouter.ts", diff: trojan, change: "modified" }]));
    renderView();
    const diff = await screen.findByTestId("file-diff");
    const section = diff.closest("section")!;
    // Nothing hidden reaches the page, so the browser cannot reorder or hide any text.
    expect(section.textContent).not.toMatch(/[\u202E\u2066\u2069\u200B]/);
    for (const cp of ["U+202E", "U+2066", "U+2069", "U+200B"]) {
      expect(diff.textContent).toContain(cp);
    }
    expect(
      within(section).getByRole("button", { name: /src\/r.*U\+202E.*outer\.ts/ }),
    ).toBeTruthy();
    expect(within(section).getByRole("alert").textContent).toMatch(
      /5 hidden or bidirectional characters/,
    );
    const warning = await screen.findByText(/contains hidden or bidirectional characters/);
    expect(section.contains(warning)).toBe(false);
  });

  it("shows no hidden-character warning for an ordinary diff", async () => {
    renderView();
    await screen.findByTestId("file-diff");
    expect(screen.queryByText(/hidden or bidirectional characters/)).toBeNull();
  });

  it("renders the retained diff exactly, line for line", async () => {
    renderView();
    const diff = await screen.findByTestId("file-diff");
    expect(diff.textContent).toBe(SMALL_DIFF.slice(0, -1).split("\n").join(""));
  });

  it("keeps approve disabled when the diff shown is not the attempt's current verified change", async () => {
    routes[`${ATTEMPT_URL}/candidate`] = () => json(candidate(undefined, "0".repeat(64)));
    renderView();
    await screen.findByText(/not the attempt's current verified change/);
    expect(await approveButton()).toHaveProperty("disabled", true);
  });

  it.each([
    [409, "diff_mismatch", /could not be checked against the verified candidate/],
    [409, "evidence_mismatch", /no longer matches its recorded digest/],
    [409, "evidence_missing", /is not retained as recorded/],
    [410, "evidence_expired", /evidence has expired/],
  ])(
    "shows no diff and cannot approve when the candidate read answers %s",
    async (status, reason, text) => {
      routes[`${ATTEMPT_URL}/candidate`] = () => json({ error: "x", reason }, status);
      renderView();
      expect(await screen.findByText(text)).toBeTruthy();
      expect(screen.queryByTestId("file-diff")).toBeNull();
      expect(await approveButton()).toHaveProperty("disabled", true);
    },
  );

  it("says why an attempt waiting for approval has no verified change to show", async () => {
    routes[ATTEMPT_URL] = () =>
      json({
        attempt: attempt("awaiting_approval", {
          verification: null,
          approval: { ready: false, blockers: ["expired_evidence:gate_run"] },
        }),
      });
    renderView();
    expect(await screen.findByText(/verified change is no longer available/)).toBeTruthy();
    expect(screen.getByText(/Proof file gate_run has expired\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /approve and open a pull request/i })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalledWith(`${ATTEMPT_URL}/candidate`, expect.anything());
  });

  it("shows readiness blockers instead of an enabled approve", async () => {
    routes[ATTEMPT_URL] = () =>
      json({
        attempt: attempt("awaiting_approval", {
          approval: { ready: false, blockers: ["expired_evidence:gate_run"] },
        }),
      });
    renderView();
    expect(await screen.findByText("Proof file gate_run has expired.")).toBeTruthy();
    expect(await approveButton()).toHaveProperty("disabled", true);
  });

  it.each([
    ["not_ready", "This attempt cannot be approved yet. The attempt holds no verified change."],
    ["already_approved", "This attempt was already approved."],
    ["not_awaiting_approval", "This attempt is no longer waiting for approval."],
    ["stale", "The attempt changed while you were reviewing it."],
    ["proof_changed", "The verified proof changed since the page loaded it."],
  ])("names a %s refusal and reads the attempt again", async (reason, text) => {
    routes[`${ATTEMPT_URL}/approve`] = () =>
      json(
        {
          error: "x",
          reason,
          ...(reason === "not_ready" ? { blockers: ["no_verified_candidate"] } : {}),
        },
        409,
      );
    renderView();
    const button = await approveButton();
    await seeEveryFile();
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    const readsBefore = fetchMock.mock.calls.filter(([u]) => u === ATTEMPT_URL).length;
    fireEvent.click(button);
    expect(await screen.findByText((t) => t.startsWith(text))).toBeTruthy();
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([u]) => u === ATTEMPT_URL).length).toBeGreaterThan(
        readsBefore,
      ),
    );
  });

  it("asks for every file to be seen again after a stale refusal, before approve re-enables", async () => {
    routes[`${ATTEMPT_URL}/approve`] = () => json({ error: "x", reason: "stale" }, 409);
    renderView();
    const button = await approveButton();
    await seeEveryFile();
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    fireEvent.click(button);
    expect(await screen.findByText(/changed while you were reviewing it/)).toBeTruthy();
    expect(await screen.findByText(/0 of 1 seen to the end/)).toBeTruthy();
    expect(button).toHaveProperty("disabled", true);
    await seeEveryFile();
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    expect(posts()).toHaveLength(1);
  });

  it("explains an agent that cannot publish (503)", async () => {
    routes[`${ATTEMPT_URL}/approve`] = () =>
      json({ status: "unavailable", reason: "agent_unsupported", detail: "x" }, 503);
    renderView();
    const button = await approveButton();
    await seeEveryFile();
    await waitFor(() => expect(button).toHaveProperty("disabled", false));
    fireEvent.click(button);
    expect(await screen.findByText(/cannot publish an approved change right now/)).toBeTruthy();
  });

  it.each([
    ["a viewer", READ_ONLY],
    ["an impersonating staff member", READ_ONLY],
    [
      "anyone while repairs are off",
      { ...READ_ONLY, enabled: false, write: true, reason: "repairs_disabled" },
    ],
  ])("shows %s the diff, but no enabled approve and no cancel", async (_label, availability) => {
    routes["/api/projects/proj-1/repair-attempts/availability"] = () => json(availability);
    renderView();
    expect(await screen.findByTestId("file-diff")).toBeTruthy();
    const button = await approveButton();
    await waitFor(() =>
      expect(screen.queryByText(/only members can approve it|Repairs are turned off/)).toBeTruthy(),
    );
    expect(button).toHaveProperty("disabled", true);
    fireEvent.click(button);
    expect(posts()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /cancel attempt/i })).toBeNull();
  });
});

describe("RepairAttemptView: cancel", () => {
  it("offers cancel to a writer while the attempt runs, and posts it", async () => {
    routes[`${ATTEMPT_URL}/cancel`] = () => json({ state: "reproducing" }, 202);
    renderView();
    const button = await screen.findByRole("button", { name: /cancel attempt/i });
    fireEvent.click(button);
    await waitFor(() => expect(posts()[0]?.[0]).toBe(`${ATTEMPT_URL}/cancel`));
  });

  it("does not offer cancel to a viewer", async () => {
    routes["/api/projects/proj-1/repair-attempts/availability"] = () => json(READ_ONLY);
    renderView();
    await screen.findByText("Reproducing");
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/projects/proj-1/repair-attempts/availability",
        expect.anything(),
      ),
    );
    expect(screen.queryByRole("button", { name: /cancel attempt/i })).toBeNull();
  });
});

describe("RepairAttemptView: the pull request and its check", () => {
  const ciStatus = (extra: Record<string, unknown> = {}) => ({
    protocol: 1,
    attemptId: "att_1",
    projectId: "proj-1",
    state: "passed",
    required: "required",
    green: true,
    reason: null,
    detail: "",
    commitSha: COMMIT,
    pullRequest: { number: 12, url: PR.url, state: "open", headSha: COMMIT },
    check: {
      workflowPath: ".github/workflows/repair-gate.yml",
      workflowId: 7,
      jobName: "TraceRoot repair gate",
    },
    runs: [],
    ignoredCheckRuns: 0,
    base: { pinned: BASE, compared: BASE, moved: false },
    notes: [],
    checkedAt: "2026-12-01T02:00:00.000Z",
    ...extra,
  });
  beforeEach(() => stub({ [ATTEMPT_URL]: () => json({ attempt: attempt("published") }) }));

  it("is green only when the status is green", async () => {
    routes[`${ATTEMPT_URL}/ci`] = () => json({ status: ciStatus() });
    renderView();
    expect(await screen.findByText("Required check passed")).toBeTruthy();
    expect(screen.getByRole("link", { name: /pull request #12/i }).getAttribute("href")).toBe(
      PR.url,
    );
  });

  it("keeps a passed check that is not required amber, and says why", async () => {
    routes[`${ATTEMPT_URL}/ci`] = () =>
      json({ status: ciStatus({ green: false, required: "not_required" }) });
    renderView();
    expect(await screen.findByText("Check passed, not verified as required")).toBeTruthy();
    expect(screen.getByText(/does not gate merging/)).toBeTruthy();
    expect(screen.queryByText("Required check passed")).toBeNull();
  });

  it.each(REPAIR_CI_STATES.filter((s) => s !== "passed").map((s) => [s]))(
    "shows a %s check by its own wording, never as passing",
    async (state) => {
      routes[`${ATTEMPT_URL}/ci`] = () => json({ status: ciStatus({ state, green: false }) });
      renderView();
      expect(await screen.findByText(CI_STATE_WORDING[state].label)).toBeTruthy();
      expect(screen.queryByText("Required check passed")).toBeNull();
    },
  );

  it("keeps the pull request link when the CI status cannot be read", async () => {
    routes[`${ATTEMPT_URL}/ci`] = () => json({ error: "x", reason: "not_published" }, 409);
    renderView();
    expect(await screen.findByText("CI status unavailable")).toBeTruthy();
    expect(screen.getByRole("link", { name: /pull request #12/i })).toBeTruthy();
  });

  it("shows a status value it does not know as unknown", async () => {
    routes[`${ATTEMPT_URL}/ci`] = () =>
      json({ status: ciStatus({ state: "skipped_by_policy", green: true }) });
    renderView();
    expect(await screen.findByText("Unknown status")).toBeTruthy();
    expect(screen.queryByText("Required check passed")).toBeNull();
  });

  it("says CI re-runs only the healthy gate", async () => {
    routes[`${ATTEMPT_URL}/ci`] = () => json({ status: ciStatus() });
    renderView();
    expect(await screen.findByText(/does not\s+run the original case again/)).toBeTruthy();
  });
});
