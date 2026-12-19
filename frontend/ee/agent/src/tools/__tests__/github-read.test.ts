import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGitHubCommitsTool,
  createGitHubPullTool,
  createGitHubPullsTool,
} from "../github-read.js";

const TOKEN = "ghs_supersecrettoken000000000000000000";

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

/** Routes the token request to the UI stub and everything else to `github`. */
function stubFetch(github: Handler, tokenStatus = 200) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith("http://ui.test/api/github/token")) {
        return new Response(JSON.stringify({ token: TOKEN }), { status: tokenStatus });
      }
      return github(url, init);
    }),
  );
  return calls;
}

const out = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("\n");

afterEach(() => vi.unstubAllGlobals());

describe("github_commits", () => {
  const tool = createGitHubCommitsTool("ws_1", "http://ui.test");

  it("lists commits with a bounded page size and sends the token only to the GitHub API", async () => {
    const calls = stubFetch(
      () =>
        new Response(
          JSON.stringify([
            {
              sha: "abcdef1234567",
              commit: { message: "fix thing\n\nlong body", author: { name: "Ann", date: "d" } },
            },
          ]),
        ),
    );
    const result = await tool.execute(
      {} as never,
      {
        repo: "acme/api",
        path: "src/a.ts",
        limit: 9999,
      } as never,
    );
    expect(out(result)).toContain("abcdef1 d Ann: fix thing");
    expect(out(result)).not.toContain("long body");
    const gh = calls.find((c) => c.url.startsWith("https://api.github.com/"))!;
    expect(gh.url).toContain("/repos/acme/api/commits");
    expect(gh.url).toContain("per_page=50");
    expect(gh.url).toContain("path=src%2Fa.ts");
    expect((gh.init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("rejects a malformed repository before any request", async () => {
    const calls = stubFetch(() => new Response("[]"));
    const result = await tool.execute({} as never, { repo: "acme/api/../x" } as never);
    expect(out(result)).toContain("Invalid repository");
    expect(calls).toHaveLength(0);
  });

  it("rejects dot segments in the repository", async () => {
    const calls = stubFetch(() => new Response("[]"));
    const result = await tool.execute({} as never, { repo: "acme/.." } as never);
    expect(out(result)).toContain("Invalid repository");
    expect(calls).toHaveLength(0);
  });

  it("says so when no installation exists", async () => {
    stubFetch(() => new Response("[]"), 404);
    const result = await tool.execute({} as never, { repo: "acme/api" } as never);
    expect(out(result)).toContain("No GitHub App installed");
  });

  it("reports a network failure as text instead of throwing", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    const result = await tool.execute({} as never, { repo: "acme/api" } as never);
    expect(out(result)).toContain("Could not reach the GitHub API");
  });

  it("never returns the token, even when the API echoes it", async () => {
    stubFetch(() => new Response(`bad credentials ${TOKEN}`, { status: 403 }));
    const result = await tool.execute({} as never, { repo: "acme/api" } as never);
    expect(out(result)).toContain("GitHub API error 403");
    expect(out(result)).not.toContain(TOKEN);
  });
});

describe("github_pulls", () => {
  const tool = createGitHubPullsTool("ws_1", "http://ui.test");

  it("marks merged pull requests", async () => {
    stubFetch(
      () =>
        new Response(
          JSON.stringify([
            {
              number: 7,
              title: "A",
              state: "closed",
              merged_at: "2026-01-01",
              user: { login: "u" },
            },
            { number: 6, title: "B", state: "closed", merged_at: null, user: { login: "u" } },
          ]),
        ),
    );
    const text = out(await tool.execute({} as never, { repo: "acme/api" } as never));
    expect(text).toContain("#7 [merged 2026-01-01]");
    expect(text).toContain("#6 [closed]");
  });
});

describe("github_pull", () => {
  const tool = createGitHubPullTool("ws_1", "http://ui.test");

  it("rejects a non-integer number before any request", async () => {
    const calls = stubFetch(() => new Response("{}"));
    const result = await tool.execute({} as never, { repo: "acme/api", number: 1.5 } as never);
    expect(out(result)).toContain("Invalid pull request number");
    expect(calls).toHaveLength(0);
  });

  it("truncates a large diff", async () => {
    const calls = stubFetch(() => new Response("+x\n".repeat(100_000)));
    const text = out(
      await tool.execute({} as never, { repo: "acme/api", number: 3, diff: true } as never),
    );
    expect(text.length).toBeLessThan(60 * 1024);
    const gh = calls.find((c) => c.url.startsWith("https://api.github.com/"))!;
    expect((gh.init?.headers as Record<string, string>).Accept).toBe("application/vnd.github.diff");
  });
});

it.each([
  ["commits", createGitHubCommitsTool, { repo: "acme/api" }],
  ["pulls", createGitHubPullsTool, { repo: "acme/api" }],
  ["pull", createGitHubPullTool, { repo: "acme/api", number: 1 }],
] as const)("stops %s after cancellation during the token request", async (_, factory, params) => {
  const controller = new AbortController();
  const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
    expect(init?.signal).toBe(controller.signal);
    controller.abort(new Error("turn cancelled"));
    return Response.json({ token: TOKEN });
  });
  vi.stubGlobal("fetch", fetch);
  await expect(
    factory("ws", "http://ui.test").execute("call", params as never, controller.signal),
  ).rejects.toThrow("turn cancelled");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("bounds diff streaming, cancels the body and labels incomplete output", async () => {
  const cancel = vi.fn();
  let delivered = 0;
  stubFetch((_url, init) => {
    expect(init?.signal).toBeDefined();
    return new Response(
      new ReadableStream(
        {
          pull(controller) {
            delivered++;
            controller.enqueue(new TextEncoder().encode("+line\n".repeat(1024)));
          },
          cancel,
        },
        { highWaterMark: 0 },
      ),
    );
  });
  const tool = createGitHubPullTool("ws", "http://ui.test");
  const result = out(
    await tool.execute(
      "call",
      { repo: "acme/api", number: 1, diff: true },
      new AbortController().signal,
    ),
  );
  expect(result).toContain("result is incomplete");
  expect(delivered).toBeLessThan(12);
  expect(cancel).toHaveBeenCalledOnce();
});

it("cancels a stalled GitHub response body when the turn aborts", async () => {
  const controller = new AbortController();
  const cancel = vi.fn();
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  stubFetch(
    () =>
      new Response(
        new ReadableStream({
          pull() {
            started();
          },
          cancel,
        }),
      ),
  );
  const pending = createGitHubPullTool("ws", "http://ui.test").execute(
    "call",
    { repo: "acme/api", number: 1, diff: true },
    controller.signal,
  );
  await reading;
  controller.abort(new Error("cancel during body"));
  await expect(pending).rejects.toThrow("cancel during body");
  expect(cancel).toHaveBeenCalledOnce();
});

it("does not call oversized single-line descriptions empty", async () => {
  stubFetch(() => Response.json({ number: 1, title: "title", body: "x".repeat(8193) }));
  const result = out(
    await createGitHubPullTool("ws", "http://ui.test").execute("call", {
      repo: "acme/api",
      number: 1,
    }),
  );
  expect(result).toContain("first line exceeds");
  expect(result).not.toContain("(no description)");
});

it("rejects oversized JSON without parsing a partial response", async () => {
  const cancel = vi.fn();
  stubFetch(
    () =>
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              controller.enqueue(new Uint8Array(3 * 1024 * 1024));
            },
            cancel,
          },
          { highWaterMark: 0 },
        ),
      ),
  );
  const result = out(
    await createGitHubCommitsTool("ws", "http://ui.test").execute("call", { repo: "acme/api" }),
  );
  expect(result).toContain("exceeded the size limit");
  expect(cancel).toHaveBeenCalledOnce();
});

it("marks a byte-capped diff with no complete first line incomplete", async () => {
  stubFetch(() => new Response("界".repeat(20000)));
  const result = out(
    await createGitHubPullTool("ws", "http://ui.test").execute("call", {
      repo: "acme/api",
      number: 1,
      diff: true,
    }),
  );
  expect(result).toContain("incomplete");
  expect(result).not.toContain("(empty diff)");
});

it("does not request a token for an already cancelled turn", async () => {
  const calls = stubFetch(() => new Response("[]"));
  await expect(
    createGitHubCommitsTool("ws", "http://ui.test").execute(
      "call",
      { repo: "acme/api" },
      AbortSignal.abort(new Error("cancelled before call")),
    ),
  ).rejects.toThrow("cancelled before call");
  expect(calls).toHaveLength(0);
});

it("passes the turn signal to GitHub and preserves cancellation during fetch", async () => {
  const controller = new AbortController();
  stubFetch((_url, init) => {
    expect(init?.signal).toBe(controller.signal);
    controller.abort(new Error("fetch cancelled"));
    throw controller.signal.reason;
  });
  await expect(
    createGitHubCommitsTool("ws", "http://ui.test").execute(
      "call",
      { repo: "acme/api" },
      controller.signal,
    ),
  ).rejects.toThrow("fetch cancelled");
});

it("bounds error streams while redacting token echoes", async () => {
  const cancel = vi.fn();
  let chunks = 0;
  stubFetch(
    () =>
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              chunks++;
              controller.enqueue(new TextEncoder().encode(`${TOKEN} ${"x".repeat(1024)}`));
            },
            cancel,
          },
          { highWaterMark: 0 },
        ),
        { status: 403 },
      ),
  );
  const result = out(
    await createGitHubCommitsTool("ws", "http://ui.test").execute("call", { repo: "acme/api" }),
  );
  expect(result).toContain("GitHub API error 403");
  expect(result).not.toContain(TOKEN);
  expect(chunks).toBeLessThan(10);
  expect(cancel).toHaveBeenCalledOnce();
});
