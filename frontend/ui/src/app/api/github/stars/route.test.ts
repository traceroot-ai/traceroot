import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

import { GET } from "./route";

function stubFetch(impl: () => Promise<unknown>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function stars(): Promise<unknown> {
  const res = await GET(new NextRequest("http://localhost/api/github/stars"));
  expect(res.status).toBe(200);
  return ((await res.json()) as { stars: unknown }).stars;
}

describe("GET /api/github/stars", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks Next.js to cache the count for an hour", async () => {
    const fetchMock = stubFetch(() =>
      Promise.resolve(new Response(JSON.stringify({ stargazers_count: 1712 }), { status: 200 })),
    );

    expect(await stars()).toBe(1712);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/traceroot-ai/traceroot",
      expect.objectContaining({
        headers: { Accept: "application/vnd.github+json" },
        signal: expect.any(AbortSignal),
        next: { revalidate: 3600 },
      }),
    );
  });

  it.each([
    [
      "GitHub rate-limits the server",
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 }),
        ),
    ],
    ["GitHub is unreachable", () => Promise.reject(new TypeError("fetch failed"))],
    [
      "the request times out",
      () =>
        Promise.reject(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        ),
    ],
    ["the body is not JSON", () => Promise.resolve(new Response("<html>", { status: 200 }))],
    [
      "the response has no star count",
      () => Promise.resolve(new Response(JSON.stringify({}), { status: 200 })),
    ],
    [
      "the star count is not a number",
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ stargazers_count: "1712" }), { status: 200 }),
        ),
    ],
  ])("returns null when %s", async (_case, impl) => {
    stubFetch(impl);

    expect(await stars()).toBeNull();
  });
});
