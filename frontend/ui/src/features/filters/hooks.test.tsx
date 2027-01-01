// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest";
import { render, cleanup, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useFilterFields, useFilterValues, useMetadataKeys } from "./hooks";
import { STATIC_FILTER_FIELDS } from "./registry";
import { getFilterValues, getMetadataKeys } from "@/lib/api/traces";

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1", email: "e@x.com" } }, isPending: false }),
}));
vi.mock("@/lib/api/traces", () => ({
  getFilterFields: vi.fn().mockResolvedValue({
    fields: [
      {
        field: "x",
        label: "X",
        type: "categorical",
        level: "SPAN_MEMBERSHIP",
        operators: ["in"],
        value_source: "static_enum",
        enum_values: [],
      },
    ],
  }),
  getFilterValues: vi.fn().mockResolvedValue({
    field: "model_name",
    values: [{ value: "gpt-4", count: 2 }],
  }),
  // The wire shape the endpoint actually answers with: a `keys` list and nothing else,
  // each row a `{value, count}` pair — the same row the categorical distinct-values list
  // uses. Spelling the field `key` here would make the suite agree with itself and
  // disagree with the server.
  getMetadataKeys: vi.fn().mockResolvedValue({
    keys: [
      { value: "session_id", count: 12 },
      { value: "tenant", count: 3 },
    ],
  }),
}));

afterEach(cleanup);

function wrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

function FieldsProbe() {
  const fields = useFilterFields("p1");
  return <div data-testid="fields">{fields.map((f) => f.field).join(",")}</div>;
}

function ValuesProbe({
  enabled,
  startAfter,
  endBefore,
  spanTimeBasis,
}: {
  enabled: boolean;
  startAfter?: string;
  endBefore?: string;
  spanTimeBasis?: "span_start" | "span_end";
}) {
  const { values } = useFilterValues(
    "p1",
    "model_name",
    startAfter,
    endBefore,
    enabled,
    spanTimeBasis,
  );
  return <div data-testid="values">{values.map((v) => v.value).join(",")}</div>;
}

function MetadataKeysProbe({
  enabled = true,
  startAfter,
  endBefore,
  spanTimeBasis,
}: {
  enabled?: boolean;
  startAfter?: string;
  endBefore?: string;
  spanTimeBasis?: "span_start" | "span_end";
}) {
  const { keys } = useMetadataKeys("p1", startAfter, endBefore, enabled, spanTimeBasis);
  return <div data-testid="keys">{keys.map((k) => `${k.value}:${k.count}`).join(",")}</div>;
}

describe("useFilterFields", () => {
  it("starts with the static fallback then swaps in the fetched registry", async () => {
    render(<FieldsProbe />, { wrapper: wrapper() });
    // Synchronous first render shows the static fallback.
    expect(screen.getByTestId("fields").textContent).toBe(
      STATIC_FILTER_FIELDS.map((f) => f.field).join(","),
    );
    await waitFor(() => expect(screen.getByTestId("fields").textContent).toBe("x"));
  });
});

describe("useFilterValues", () => {
  it("returns fetched distinct values when enabled", async () => {
    render(<ValuesProbe enabled />, { wrapper: wrapper() });
    await waitFor(() => expect(screen.getByTestId("values").textContent).toBe("gpt-4"));
  });

  it("stays empty while disabled (lazy until the field is picked)", () => {
    render(<ValuesProbe enabled={false} />, { wrapper: wrapper() });
    expect(screen.getByTestId("values").textContent).toBe("");
  });

  it("passes both window bounds to the distinct-values request", async () => {
    render(
      <ValuesProbe enabled startAfter="2026-06-01T00:00:00Z" endBefore="2026-06-02T00:00:00Z" />,
      {
        wrapper: wrapper(),
      },
    );
    await waitFor(() =>
      expect(getFilterValues).toHaveBeenCalledWith(
        "p1",
        "model_name",
        "2026-06-01T00:00:00Z",
        "2026-06-02T00:00:00Z",
        expect.anything(),
        undefined,
      ),
    );
  });

  it("keeps span_start and span_end answers in separate cache entries", async () => {
    // Same project, field and window in every render: the ONLY difference is the
    // time basis. A cache key without the basis would serve the first answer to
    // both renders and this test would fail on the second rendered value.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    const getFilterValuesMock = vi.mocked(getFilterValues);
    getFilterValuesMock.mockReset();
    getFilterValuesMock.mockImplementation(async (_p, _f, _s, _e, _u, basis) => ({
      field: "model_name",
      values: [{ value: basis === "span_end" ? "end-only" : "start-only", count: 1 }],
    }));

    const props = {
      enabled: true,
      startAfter: "2026-06-01T00:00:00Z",
      endBefore: "2026-06-02T00:00:00Z",
    } as const;

    // 1. Start-keyed render: one fetch, start-keyed answer.
    const start = render(<ValuesProbe {...props} spanTimeBasis="span_start" />, { wrapper });
    await waitFor(() => expect(screen.getByTestId("values").textContent).toBe("start-only"));
    expect(getFilterValuesMock).toHaveBeenCalledTimes(1);
    expect(getFilterValuesMock).toHaveBeenLastCalledWith(
      "p1",
      "model_name",
      props.startAfter,
      props.endBefore,
      expect.anything(),
      "span_start",
    );
    start.unmount();

    // 2. End-keyed render: a SECOND fetch, and its own answer — the start cache
    //    must not be reused just because project/field/window are identical.
    const end = render(<ValuesProbe {...props} spanTimeBasis="span_end" />, { wrapper });
    await waitFor(() => expect(screen.getByTestId("values").textContent).toBe("end-only"));
    expect(getFilterValuesMock).toHaveBeenCalledTimes(2);
    expect(getFilterValuesMock).toHaveBeenLastCalledWith(
      "p1",
      "model_name",
      props.startAfter,
      props.endBefore,
      expect.anything(),
      "span_end",
    );
    end.unmount();

    // 3. Switching back reuses the start-keyed cache entry (30s staleTime):
    //    no third request, and the first basis' answer comes back.
    render(<ValuesProbe {...props} spanTimeBasis="span_start" />, { wrapper });
    await waitFor(() => expect(screen.getByTestId("values").textContent).toBe("start-only"));
    expect(getFilterValuesMock).toHaveBeenCalledTimes(2);

    getFilterValuesMock.mockReset();
    getFilterValuesMock.mockResolvedValue({
      field: "model_name",
      values: [{ value: "gpt-4", count: 2 }],
    });
  });
});

describe("useMetadataKeys", () => {
  it("returns the discovered keys in the order the backend ranked them", async () => {
    render(<MetadataKeysProbe />, { wrapper: wrapper() });
    await waitFor(() =>
      expect(screen.getByTestId("keys").textContent).toBe("session_id:12,tenant:3"),
    );
  });

  it("passes both window bounds to the discovery request", async () => {
    // The key list is only valid inside the window it was gathered in, so the window the
    // user is looking at is the question that gets asked.
    render(
      <MetadataKeysProbe startAfter="2026-06-01T00:00:00Z" endBefore="2026-06-02T00:00:00Z" />,
      {
        wrapper: wrapper(),
      },
    );
    await waitFor(() =>
      expect(getMetadataKeys).toHaveBeenCalledWith(
        "p1",
        "2026-06-01T00:00:00Z",
        "2026-06-02T00:00:00Z",
        expect.anything(),
        undefined,
      ),
    );
  });

  it("threads span_end into metadata-key discovery", async () => {
    render(
      <MetadataKeysProbe
        startAfter="2026-06-01T00:00:00Z"
        endBefore="2026-06-02T00:00:00Z"
        spanTimeBasis="span_end"
      />,
      { wrapper: wrapper() },
    );
    await waitFor(() =>
      expect(getMetadataKeys).toHaveBeenCalledWith(
        "p1",
        "2026-06-01T00:00:00Z",
        "2026-06-02T00:00:00Z",
        expect.anything(),
        "span_end",
      ),
    );
  });

  it("stays empty while disabled (the discovery fetch is opt-in)", () => {
    render(<MetadataKeysProbe enabled={false} />, { wrapper: wrapper() });
    expect(screen.getByTestId("keys").textContent).toBe("");
  });
});
