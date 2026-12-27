// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ScorersView } from "./scorers-view";
import { ScorerDetailView } from "./scorer-detail-view";
import type { ScorerCatalogDetail, ScorerCatalogEntry } from "./types";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));

const version = {
  id: "definition-1",
  name: "Quality",
  version: "v1",
  definitionHash: "fingerprint-1",
  provenance: "reported" as const,
  method: "code" as const,
  reportedAt: "2026-12-01T00:00:00Z",
  description: null,
  requiredInputs: ["output"],
  model: null,
  language: "python",
  sourceCode: "return output == expected",
  messages: null,
  prompt: null,
  metrics: [{ name: "exact", valueType: "boolean", direction: "higher_is_better", threshold: 0 }],
};
const sdk: ScorerCatalogEntry = {
  id: "sdk-check",
  source: "sdk",
  key: "quality",
  name: "Quality",
  method: "code",
  latestVersion: "v1",
  lastUsed: null,
  definitionCount: 1,
  requiredInputs: ["output"],
  sourceAvailable: true,
  href: "/projects/p1/scorers/sdk/sdk-check",
  versions: [version],
};
const detector: ScorerCatalogEntry = {
  ...sdk,
  id: "detector-check",
  source: "detector",
  method: "llm_judge",
  latestVersion: null,
  requiredInputs: null,
  href: "/projects/p1/scorers/detector/detector-check",
  versions: [],
};
const detail: ScorerCatalogDetail = {
  ...sdk,
  warnings: ["Two reported fingerprints share this declared version."],
  results: [
    {
      id: "s1",
      kind: "evaluation",
      metricName: "exact",
      version: "v1",
      definitionHash: null,
      attribution: "ambiguous",
      status: "failed",
      value: false,
      passed: false,
      error: null,
      explanation: "Mismatch",
      at: "2026-12-01T00:00:00Z",
      runId: "run1",
      testCaseId: "case1",
      sourceTraceId: null,
      href: "/projects/p1/evaluations/run1",
    },
  ],
  usageLinks: [
    { kind: "evaluation", id: "run1", label: "run1", href: "/projects/p1/evaluations/run1" },
  ],
};

function mount(node: React.ReactNode) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      {node}
    </QueryClientProvider>,
  );
}
function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("read-only scorer discovery", () => {
  it("keeps same-name sources separate and filters through project-scoped GETs", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input);
      return reply({
        data: url.includes("source=detector") ? [detector] : [sdk, detector],
        meta: { readOnly: true, nextCursor: null, windowed: false },
      });
    });
    vi.stubGlobal("fetch", fetcher);
    mount(<ScorersView projectId="p1" />);
    await screen.findAllByRole("link", { name: "Quality" });
    expect(
      screen.getAllByRole("link", { name: "Quality" }).map((a) => a.getAttribute("href")),
    ).toEqual([sdk.href, detector.href]);
    fireEvent.change(screen.getByLabelText("Scorer source"), { target: { value: "detector" } });
    await waitFor(() => expect(screen.getAllByRole("link", { name: "Quality" })).toHaveLength(1));
    expect(
      fetcher.mock.calls.some(([url]) =>
        String(url).includes("/api/projects/p1/scorers?limit=50&source=detector"),
      ),
    ).toBe(true);
    expect(screen.queryByRole("button", { name: /create|new scorer|run|try it/i })).toBeNull();
    expect(
      fetcher.mock.calls.every(
        ([, init]) => !(init as RequestInit)?.method || (init as RequestInit).method === "GET",
      ),
    ).toBe(true);
  });

  it("retains cursor pagination and resets it when the query changes", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      reply({
        data: [sdk],
        meta: {
          readOnly: true,
          windowed: true,
          nextCursor: String(input).includes("cursor=") ? null : "page-two",
        },
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    mount(<ScorersView projectId="p1" />);
    await screen.findByText(/Showing a bounded window/);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() =>
      expect(fetcher.mock.calls.some(([url]) => String(url).includes("cursor=page-two"))).toBe(
        true,
      ),
    );
    fireEvent.change(screen.getByLabelText("Search scorers"), {
      target: { value: "new criterion" },
    });
    await waitFor(() =>
      expect(String(fetcher.mock.calls.at(-1)?.[0])).toContain("search=new+criterion"),
    );
    expect(String(fetcher.mock.calls.at(-1)?.[0])).not.toContain("cursor=");
    expect(screen.getByText("Page 1")).toBeTruthy();
  });

  it("reports request failures instead of presenting an empty successful catalog", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply({ error: "Forbidden" }, 403)),
    );
    mount(<ScorersView projectId="p1" />);
    await screen.findByText("Could not load scorers.");
    expect(screen.queryByText(/No checks match/)).toBeNull();
  });
});

describe("read-only scorer evidence", () => {
  it("shows reported definition/policy and preserves a false failed value with ambiguous attribution", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply({ data: detail, meta: { readOnly: true, windowed: true } })),
    );
    mount(<ScorerDetailView projectId="p1" source="sdk" id="sdk-check" />);
    await screen.findByText("return output == expected");
    expect(screen.getAllByText("Not reported", { selector: "dd" }).length).toBeGreaterThan(0);
    expect(screen.getByText("0", { selector: "td" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "SDK scorer docs" }).getAttribute("href")).toBe(
      "https://traceroot.ai/docs/evals/scorers",
    );
    fireEvent.click(screen.getByRole("tab", { name: "Results" }));
    expect(screen.getByText("false", { selector: "td" })).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(screen.getByText("Definition attribution is ambiguous")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open evidence" }).getAttribute("href")).toBe(
      "/projects/p1/evaluations/run1",
    );
    fireEvent.click(screen.getByRole("tab", { name: "Used by" }));
    expect(screen.getByRole("link", { name: "run1" })).toBeTruthy();
  });

  it("never converts a detector's raw identified=false or unavailable result into a passed grade", async () => {
    const replay = {
      ...detail.results[0],
      kind: "replay" as const,
      passed: null,
      metricName: null,
      attribution: "exact" as const,
      status: "completed",
      error: null,
    };
    const d: ScorerCatalogDetail = {
      ...detail,
      ...detector,
      sourceAvailable: false,
      warnings: [],
      results: [
        replay,
        {
          ...replay,
          id: "unavailable",
          status: "unavailable",
          value: null,
          error: "Required spans are missing",
        },
      ],
      usageLinks: [],
      versions: [
        {
          ...version,
          provenance: "captured",
          method: "llm_judge",
          sourceCode: null,
          prompt: "Find policy violations",
          requiredInputs: null,
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply({ data: d, meta: { readOnly: true, windowed: false } })),
    );
    mount(<ScorerDetailView projectId="p1" source="detector" id="detector-check" />);
    await screen.findByText("Find policy violations");
    expect(screen.getByText("Source detector unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Results" }));
    expect(screen.getByText("No issue found")).toBeTruthy();
    expect(screen.getByText("Required spans are missing")).toBeTruthy();
    expect(screen.queryByText("Passed")).toBeNull();
    const unavailable = screen.getByText("Required spans are missing").closest("tr")!;
    expect(within(unavailable).queryByText("No issue found")).toBeNull();
  });

  it("inspects separately observed fingerprints under the same declared version", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        reply({
          data: {
            ...detail,
            versions: [
              version,
              {
                ...version,
                id: "definition-2",
                definitionHash: "fingerprint-2",
                sourceCode: "return improved_check(output)",
              },
            ],
          },
          meta: { readOnly: true, windowed: false },
        }),
      ),
    );
    mount(<ScorerDetailView projectId="p1" source="sdk" id="sdk-check" />);
    await screen.findByText("return output == expected");
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Inspect" })[1]);
    expect(screen.getByText("return improved_check(output)")).toBeTruthy();
    expect(screen.getByText("fingerprint-2", { selector: "span" })).toBeTruthy();
  });

  it("distinguishes a current detector projection from a captured execution snapshot", async () => {
    const current = {
      ...version,
      id: "current",
      provenance: "current" as const,
      sourceCode: null,
      prompt: "Current criterion",
      configuration: { source: "system" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        reply({
          data: {
            ...detail,
            ...detector,
            versions: [
              current,
              { ...current, id: "captured", provenance: "captured", prompt: "Earlier criterion" },
            ],
          },
          meta: { readOnly: true, windowed: false },
        }),
      ),
    );
    mount(<ScorerDetailView projectId="p1" source="detector" id="detector-check" />);
    await screen.findByText("Current criterion");
    expect(screen.getByText("Current configuration", { selector: "summary" })).toBeTruthy();
    expect(screen.queryByText("Captured configuration", { selector: "summary" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Observed definition"), {
      target: { value: "captured" },
    });
    expect(screen.getByText("Earlier criterion")).toBeTruthy();
    expect(screen.getByText("Captured configuration", { selector: "summary" })).toBeTruthy();
  });

  it("does not fabricate a definition for result-only observations", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        reply({ data: { ...detail, versions: [] }, meta: { readOnly: true, windowed: false } }),
      ),
    );
    mount(<ScorerDetailView projectId="p1" source="sdk" id="sdk-check" />);
    await screen.findByText("No definition was reported for these result observations.");
    expect(screen.queryByRole("button", { name: /create|edit|run|try it/i })).toBeNull();
  });
});
