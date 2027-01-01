// @vitest-environment jsdom
/**
 * A long run name (the candidate version) on the Evaluations runs list stays on one
 * line, is cut with an ellipsis at a fixed width, and shows in full on hover, so one
 * long name no longer widens the whole table. The run number stays visible beside it.
 * jsdom does no layout, so the cut is checked by the classes that make it.
 */
import * as React from "react";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@/components/ui/toast";

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "p1" }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/projects/p1/evaluations",
}));
vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));

import { EvaluationsView } from "./views/evaluations-view";

const LONG_VERSION =
  "repeated-inputs-b-candidate-gpt-4o-mini-2024-07-18-system-prompt-v7-temperature-0.2-retry-3";
const SHORT_VERSION = "git:4a91c02";

const run = (id: string, runNumber: number, candidateVersion: string) => ({
  id,
  evaluationId: "eval1",
  datasetId: "ds1",
  datasetVersionId: "dv1",
  runNumber,
  candidateVersion,
  status: "completed",
  caseCount: 1,
  startedAt: "2026-07-17T10:24:00Z",
  evaluationName: "Billing routing",
  datasetName: "Billing routing",
  datasetVersionLabel: "v1",
});

beforeEach(() => {
  global.fetch = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [run("run3", 3, LONG_VERSION), run("run27", 27, SHORT_VERSION)],
      meta: { page: 0, limit: 50, total: 2 },
    }),
  })) as unknown as typeof fetch;
});
afterEach(() => cleanup());

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <EvaluationsView projectId="p1" />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const classesOf = (el: Element | null) => (el?.getAttribute("class") ?? "").split(/\s+/);

describe("runs list run name", () => {
  it("cuts a long run name with an ellipsis inside a fixed maximum width", async () => {
    mount();
    const name = await screen.findByText(LONG_VERSION);
    // One line, cut with an ellipsis, and allowed to shrink below its text width.
    expect(classesOf(name)).toEqual(expect.arrayContaining(["truncate", "min-w-0"]));
    // The box it shrinks within has a fixed maximum width, so the column stops there.
    expect(classesOf(name.parentElement).some((c) => /^max-w-\[\d+px\]$/.test(c))).toBe(true);
  });

  it("keeps the run number visible beside a cut name", async () => {
    mount();
    const name = await screen.findByText(LONG_VERSION);
    const runNumber = screen.getByText("#3");
    expect(name.contains(runNumber)).toBe(false);
    expect(classesOf(runNumber)).toContain("shrink-0");
    expect(name.parentElement?.contains(runNumber)).toBe(true);
  });

  it("shows the full run name on hover", async () => {
    mount();
    await screen.findByText(LONG_VERSION);
    const hover = screen.getByTitle(`${LONG_VERSION} #3`);
    expect(hover.contains(screen.getByText(LONG_VERSION))).toBe(true);
  });

  it("leaves a short run name as it was", async () => {
    mount();
    const name = await screen.findByText(SHORT_VERSION);
    // The whole name is rendered (no cut in code), followed by its run number.
    expect(name.textContent).toBe(SHORT_VERSION);
    expect(name.closest("td")?.textContent).toBe(`${SHORT_VERSION} #27`);
    expect(screen.getByTitle(`${SHORT_VERSION} #27`)).toBeDefined();
  });
});
