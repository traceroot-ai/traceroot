import { afterEach, describe, expect, it, vi } from "vitest";
import { createCheckGitHubAccessTool } from "../github-access.js";

const TOKEN = "ghs_supersecrettoken000000000000000000";
const tokenResponse = () => new Response(JSON.stringify({ token: TOKEN }));

/** A request that only ever ends when its caller cancels it. */
const pendingUntilAborted = (init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });

const check = (signal?: AbortSignal) =>
  createCheckGitHubAccessTool("ws_1", "http://ui.test").execute(
    "call",
    { repo: "org/repo" },
    signal,
  );
const textOf = (result: Awaited<ReturnType<typeof check>>) =>
  result.content.map((c) => ("text" in c ? c.text : "")).join("\n");

afterEach(() => vi.unstubAllGlobals());

describe("check_github_access", () => {
  it.each([
    ["token", 0],
    ["repository", 1],
  ])("cancels a pending %s request with the turn", async (_name, answered) => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
      fetchMock.mock.calls.length <= answered
        ? Promise.resolve(tokenResponse())
        : pendingUntilAborted(init),
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    const result = check(controller.signal);
    const outcome = expect(result).rejects.toThrow("aborted");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(answered + 1));
    controller.abort();

    await outcome;
    expect(fetchMock).toHaveBeenCalledTimes(answered + 1);
  });

  it("cancels a response body that stops arriving", async () => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(stalled));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    const outcome = expect(check(controller.signal)).rejects.toThrow("aborted");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    controller.abort();

    await outcome;
    expect(cancelled).toBe(true);
  });

  it("reads only the start of a large error response", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(new Response("x".repeat(1024 * 1024), { status: 500 })),
    );
    const text = textOf(await check());
    expect(text).toContain("GitHub API error: 500");
    expect(text.length).toBeLessThan(10 * 1024);
  });

  it("confirms access and reports the default branch", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(new Response(JSON.stringify({ default_branch: "main" }))),
    );
    expect(textOf(await check())).toContain("Default branch: main");
  });
});
