// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: nav.push }) }));

import { StartRepairDialog } from "./StartRepairDialog";

const BASE = "1".repeat(40);
const READY = {
  status: "ready",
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
  reviewedBaseline: {
    runPath: "evals/baseline/run.json",
    runSha256: "6".repeat(64),
    casesPath: "evals/baseline/run.cases.jsonl",
    casesSha256: "7".repeat(64),
    lastChangedCommit: "3".repeat(40),
  },
  originalCase: { caseId: "finding-f-1", casesSha256: "5".repeat(64) },
  confirm: {
    baseSha: BASE,
    baselineRunSha256: "6".repeat(64),
    baselineCasesSha256: "7".repeat(64),
    lastChangedCommit: "3".repeat(40),
  },
};
const SOURCE = { traceId: "trace-1", findingId: "f-1", signalId: null };
const SEED = { gitRepo: "acme/support-agent", gitRef: "main", input: '{"q":"refund"}' };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let answers: { prepare: () => Response; start: () => Response };
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  answers = {
    prepare: () => json(READY),
    start: () =>
      json(
        { attempt: { attemptId: "att_9", state: "pending", statusPath: "/x" }, created: true },
        202,
      ),
  };
  fetchMock = vi.fn(async (url: string) =>
    url.endsWith("/prepare") ? answers.prepare() : answers.start(),
  );
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  nav.push.mockReset();
});

function renderDialog(onOpenChange = vi.fn()) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <StartRepairDialog
        open
        onOpenChange={onOpenChange}
        projectId="proj-1"
        source={SOURCE}
        seed={SEED}
      />
    </QueryClientProvider>,
  );
  return onOpenChange;
}

const body = (index: number) => JSON.parse(fetchMock.mock.calls[index][1].body as string);
const fillExpected = () =>
  fireEvent.change(screen.getByPlaceholderText('{"tool": "refunds.create"}'), {
    target: { value: '{"tool":"refunds.create"}' },
  });
const check = () => fireEvent.click(screen.getByRole("button", { name: "Check repository" }));

describe("StartRepairDialog", () => {
  it("prefills the form from the trace and checks nothing until every field is valid", () => {
    renderDialog();
    expect(screen.getByDisplayValue("acme/support-agent")).toBeTruthy();
    expect(screen.getByDisplayValue("finding-f-1")).toBeTruthy();
    check();
    expect(screen.getByText(/must be JSON/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("checks the start, shows what it pins and the risk, and starts only once the baseline is confirmed", async () => {
    const onOpenChange = renderDialog();
    fillExpected();
    check();
    expect(await screen.findByText("What this attempt will pin")).toBeTruthy();
    expect(fetchMock.mock.calls[0][0]).toBe("/api/projects/proj-1/repair-attempts/prepare");
    expect(body(0)).toEqual({
      source: { traceId: "trace-1", spanId: null, findingId: "f-1", signalId: null },
      repository: { owner: "acme", name: "support-agent", baseRef: "main" },
      originalCase: {
        id: "finding-f-1",
        input: { q: "refund" },
        expected: { tool: "refunds.create" },
      },
    });
    expect(screen.getByText("evals/baseline/run.json")).toBeTruthy();
    const risk = screen.getByRole("note", { name: "Repair risk" });
    expect(risk.textContent).toContain("can reach GitHub");
    expect(risk.textContent).toContain("send your repository's source out of the sandbox");
    expect(risk.textContent).toContain("makes no change for your repository");
    expect(risk.textContent).toContain("stops as blocked before the model runs");
    expect(risk.textContent).not.toMatch(/fixture/i);
    const docs = within(risk).getByRole("link", { name: "Read about the sandbox network" });
    expect(docs.getAttribute("href")).toBe(
      "https://traceroot.ai/docs/evals/repairs#security-and-the-sandbox-network",
    );
    expect(docs.getAttribute("rel")).toBe("noopener noreferrer");
    expect(risk.textContent).toContain("send your repository's source");

    const start = screen.getByRole("button", { name: "Start repair" });
    expect(start).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Confirm the reviewed baseline" }));
    expect(start).toHaveProperty("disabled", false);
    fireEvent.click(start);

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/projects/proj-1/repairs/att_9"));
    expect(fetchMock.mock.calls[1][0]).toBe("/api/projects/proj-1/repair-attempts");
    const sent = body(1);
    expect(sent).toMatchObject({
      sessionId: null,
      confirm: READY.confirm,
      originalCase: body(0).originalCase,
    });
    expect(sent.idempotencyKey).toMatch(/^start-/);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows why a repository cannot start a repair, with no start button", async () => {
    answers.prepare = () =>
      json({
        status: "blocked",
        reason: "unsupported",
        detail: "No .traceroot/repair.json at main",
      });
    renderDialog();
    fillExpected();
    check();
    expect(
      await screen.findByText(
        /does not have a supported repair recipe\. No \.traceroot\/repair\.json/,
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start repair" })).toBeNull();
  });

  it.each([
    [
      503,
      { status: "unavailable", reason: "agent_unsupported", detail: "x" },
      /does not support repairs/,
    ],
    [410, { error: "x", reason: "trace_expired" }, /has expired/],
    [403, { error: "Forbidden" }, /cannot start repairs here/],
  ])("explains a check refused with %s", async (status, answer, text) => {
    answers.prepare = () => json(answer, status);
    renderDialog();
    fillExpected();
    check();
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByText("What this attempt will pin")).toBeNull();
  });

  it("sends the member back to check again when the confirmation went stale", async () => {
    answers.start = () => json({ error: "x", reason: "confirmation_stale" }, 409);
    renderDialog();
    fillExpected();
    check();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Confirm the reviewed baseline" }));
    fireEvent.click(screen.getByRole("button", { name: "Start repair" }));
    expect(await screen.findByText(/branch moved or the reviewed baseline changed/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check repository" })).toBeTruthy();
    expect(nav.push).not.toHaveBeenCalled();
  });

  it("locks the form while a check is in flight, so its answer describes what was sent", async () => {
    let release: (r: Response) => void = () => {};
    answers.prepare = () => new Promise<Response>((r) => (release = r)) as never;
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/prepare") ? answers.prepare() : answers.start(),
    );
    renderDialog();
    fillExpected();
    check();
    const branch = screen.getByDisplayValue("main") as HTMLInputElement;
    await waitFor(() => expect(branch.closest("fieldset")?.disabled).toBe(true));
    release(json(READY));
    await screen.findByText("What this attempt will pin");
    expect(branch.closest("fieldset")?.disabled).toBe(false);
  });

  it("drops the check when a field changes after it", async () => {
    renderDialog();
    fillExpected();
    check();
    await screen.findByText("What this attempt will pin");
    fireEvent.change(screen.getByDisplayValue("main"), { target: { value: "release" } });
    expect(screen.queryByText("What this attempt will pin")).toBeNull();
    expect(screen.getByRole("button", { name: "Check repository" })).toBeTruthy();
  });

  it("stacks its fields into one column on a narrow screen", () => {
    renderDialog();
    const repo = screen.getByDisplayValue("acme/support-agent");
    expect(repo.closest(".grid")?.className).toContain("grid-cols-1");
    expect(repo.closest(".grid")?.className).toContain("sm:grid-cols-2");
  });
});
