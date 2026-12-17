import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

// The route keeps its shared request and failure backoff in module state, so
// each test loads a fresh copy.
async function loadGET() {
  vi.resetModules();
  return (await import("./route")).GET;
}

function stubFetch(impl: () => Promise<unknown>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const ok = (stars: unknown) =>
  Promise.resolve(new Response(JSON.stringify({ stargazers_count: stars }), { status: 200 }));
const rateLimited = () =>
  Promise.resolve(
    new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 }),
  );

async function stars(GET?: Awaited<ReturnType<typeof loadGET>>): Promise<unknown> {
  GET ??= await loadGET();
  const res = await GET(new NextRequest("http://localhost/api/github/stars"));
  expect(res.status).toBe(200);
  return ((await res.json()) as { stars: unknown }).stars;
}

describe("GET /api/github/stars", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("asks GitHub with a timeout and keeps Next.js's fetch cache out of it", async () => {
    const fetchMock = stubFetch(() => ok(1712));

    expect(await stars()).toBe(1712);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/traceroot-ai/traceroot",
      expect.objectContaining({
        headers: { Accept: "application/vnd.github+json" },
        signal: expect.any(AbortSignal),
        cache: "no-store",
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

  it("shares one GitHub request between concurrent callers", async () => {
    let release!: () => void;
    const fetchMock = stubFetch(() =>
      new Promise<void>((resolve) => (release = resolve)).then(() => ok(1712)),
    );
    const GET = await loadGET();

    const pending = Promise.all([stars(GET), stars(GET), stars(GET)]);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    release();

    expect(await pending).toEqual([1712, 1712, 1712]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops asking GitHub for five minutes after a failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetchMock = stubFetch(rateLimited);
    const GET = await loadGET();

    expect(await stars(GET)).toBeNull();
    expect(await stars(GET)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    expect(await stars(GET)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation(() => ok(1712));
    vi.advanceTimersByTime(1);
    expect(await stars(GET)).toBe(1712);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a good count for an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetchMock = stubFetch(() => ok(1712));
    const GET = await loadGET();

    expect(await stars(GET)).toBe(1712);
    vi.advanceTimersByTime(60 * 60 * 1000 - 1);
    expect(await stars(GET)).toBe(1712);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation(() => ok(1800));
    vi.advanceTimersByTime(1);
    expect(await stars(GET)).toBe(1800);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("backs off a failed hourly refresh and keeps the last good count", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetchMock = stubFetch(() => ok(1712));
    const GET = await loadGET();
    expect(await stars(GET)).toBe(1712);

    vi.advanceTimersByTime(60 * 60 * 1000);
    fetchMock
      .mockImplementationOnce(rateLimited)
      .mockImplementationOnce(rateLimited)
      .mockImplementationOnce(() => Promise.resolve(new Response("server error", { status: 500 })));

    expect([await stars(GET), await stars(GET), await stars(GET)]).toEqual([1712, 1712, 1712]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The refresh went through the same timeout as the first call.
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(await stars(GET)).toBe(1712);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps the last good count when a refresh has no count, then recovers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetchMock = stubFetch(() => ok(1712));
    const GET = await loadGET();
    expect(await stars(GET)).toBe(1712);

    vi.advanceTimersByTime(60 * 60 * 1000);
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({}), { status: 200 })),
    );
    expect(await stars(GET)).toBe(1712);

    vi.advanceTimersByTime(5 * 60 * 1000);
    fetchMock.mockImplementation(() => ok(1800));
    expect(await stars(GET)).toBe(1800);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
