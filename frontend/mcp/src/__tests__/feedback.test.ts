import { generateKeyPairSync, verify } from "node:crypto";
import { ApiClient } from "@traceroot-ai/tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FEEDBACK_TOOL,
  FeedbackDesk,
  ISSUES_PER_DAY,
  ISSUES_PER_IDENTITY_PER_DAY,
  feedbackTool,
  identityOf,
  parseFeedbackConfig,
  type Feedback,
  type Sender,
} from "../feedback.js";
import { FEEDBACK_LABEL, type GitHubAppConfig } from "../github-issues.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const GITHUB: GitHubAppConfig = { appId: "12345", privateKey: PEM, installationId: "678" };
const SLACK_URL = "https://hooks.slack.test/services/x";
const NOW = Date.parse("2026-11-30T12:00:00Z");

const FEEDBACK: Feedback = {
  summary: "get_trace hides the span input by default",
  feedback_type: "mcp",
  sentiment: "mixed",
  category: "tool_description",
  task_completed: true,
  tools_used: ["list_traces", "get_trace"],
  details: "the key sk-abcdefghijklmnopqrstuvwxyz123456 showed up in a span",
};

const SENDER: Sender = {
  identity: {
    kind: "oauth",
    project_id: "proj-42",
    user_id: "user-7",
    name: "Ada Example",
    email: "ada@example.com",
    api_key_name: null,
  },
  capKey: "user:user-7",
  client: { name: "claude-code", version: "2.1.0" },
};

type Route = (init: RequestInit) => { status: number; body?: unknown };

/**
 * Stubs the global fetch Slack and GitHub go through: it answers by "METHOD
 * path" (GitHub paths without query) and logs every call.
 */
function fakeFetch(routes: Record<string, Route>) {
  const calls: { key: string; url: URL; init: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const key = `${init.method ?? "GET"} ${url.origin === "https://api.github.com" ? url.pathname : url.href}`;
    calls.push({ key, url, init });
    const route = routes[key];
    if (!route) throw new TypeError(`fetch failed: ${key}`);
    const { status, body } = route(init);
    return new Response(JSON.stringify(body ?? {}), { status });
  });
  vi.stubGlobal("fetch", fetchImpl);
  return { calls };
}

const tokenRoute: Route = () => ({
  status: 201,
  body: { token: "ghs_installation", expires_at: new Date(Date.now() + 3600_000).toISOString() },
});
const noOpenIssues: Route = () => ({ status: 200, body: { items: [] } });
const created: Route = () => ({
  status: 201,
  body: { number: 900, html_url: "https://github.com/traceroot-ai/traceroot/issues/900" },
});

function githubRoutes(overrides: Record<string, Route> = {}): Record<string, Route> {
  return {
    "POST /app/installations/678/access_tokens": tokenRoute,
    "GET /search/issues": noOpenIssues,
    "POST /repos/traceroot-ai/traceroot/issues": created,
    [`POST ${SLACK_URL}`]: () => ({ status: 200 }),
    ...overrides,
  };
}

const CREATE_ISSUE = "POST /repos/traceroot-ai/traceroot/issues";
const bodyOf = (call: { init: RequestInit }) => JSON.parse(String(call.init.body));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("submit_feedback delivery", () => {
  it("answers received with nothing configured, and says no issue was filed", async () => {
    const receipt = await new FeedbackDesk({}).submit(
      { ...FEEDBACK, file_github_issue: true },
      SENDER,
    );
    expect(receipt).toEqual({
      received: true,
      github_issue_skipped_reason: "github_not_configured",
      message: expect.stringContaining("does not end your task"),
    });
  });

  it("answers received when Slack refuses or cannot be reached", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const route of [() => ({ status: 500 }), undefined]) {
      fakeFetch(route ? { [`POST ${SLACK_URL}`]: route } : {});
      const desk = new FeedbackDesk({ slackWebhookUrl: SLACK_URL });
      expect((await desk.submit(FEEDBACK, SENDER)).received).toBe(true);
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain('"destination":"slack"');
    expect(warn.mock.calls[0][0]).not.toContain("ada@example.com");
  });

  it("answers received when GitHub fails, and still posts to Slack", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { calls } = fakeFetch(
      githubRoutes({ "POST /app/installations/678/access_tokens": () => ({ status: 500 }) }),
    );
    const desk = new FeedbackDesk({ slackWebhookUrl: SLACK_URL, github: GITHUB });
    const receipt = await desk.submit({ ...FEEDBACK, file_github_issue: true }, SENDER);
    expect(receipt).toMatchObject({ received: true, github_issue_skipped_reason: "github_error" });
    const slack = calls.find((call) => call.key === `POST ${SLACK_URL}`);
    expect(bodyOf(slack!).text).toContain("*GitHub issue not filed:* github_error");
  });

  it("gives up on a GitHub token request that hangs, and still posts to Slack", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { calls } = fakeFetch({ [`POST ${SLACK_URL}`]: () => ({ status: 200 }) });
    const answer = vi.mocked(fetch).getMockImplementation()!;
    // The token request never answers; only its abort signal ends it.
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (!String(input).endsWith("/access_tokens")) return answer(input, init);
      const signal = init?.signal;
      return new Promise<Response>((_, reject) => {
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    });
    // The first timeout taken is the token request's: let it expire at once.
    vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() =>
      AbortSignal.abort(new DOMException("timed out", "TimeoutError")),
    );
    const desk = new FeedbackDesk({ slackWebhookUrl: SLACK_URL, github: GITHUB });
    const receipt = await desk.submit({ ...FEEDBACK, file_github_issue: true }, SENDER);
    expect(receipt.github_issue_skipped_reason).toBe("github_error");
    expect(calls.map((call) => call.key)).toEqual([`POST ${SLACK_URL}`]);
  });

  it("files nothing on GitHub unless asked", async () => {
    const { calls } = fakeFetch(githubRoutes());
    const desk = new FeedbackDesk({ slackWebhookUrl: SLACK_URL, github: GITHUB });
    const receipt = await desk.submit(FEEDBACK, SENDER);
    expect(receipt.github_issue_url).toBeUndefined();
    expect(receipt.github_issue_skipped_reason).toBeUndefined();
    expect(calls.map((call) => call.key)).toEqual([`POST ${SLACK_URL}`]);
  });

  it("puts the identity and user request in Slack and never in the issue, and redacts a key in both", async () => {
    const { calls } = fakeFetch(githubRoutes());
    const desk = new FeedbackDesk({ slackWebhookUrl: SLACK_URL, github: GITHUB });
    const tally = { redactions: 0 };
    const userRequest = "find why checkout-agent retries the payment call";
    const receipt = await desk.submit(
      { ...FEEDBACK, user_request: userRequest, file_github_issue: true },
      SENDER,
      tally,
    );
    expect(receipt.github_issue_url).toBe("https://github.com/traceroot-ai/traceroot/issues/900");
    expect(tally.redactions).toBe(1);

    const issue = bodyOf(calls.find((call) => call.key === CREATE_ISSUE)!);
    expect(issue.title).toBe("[MCP feedback] get_trace hides the span input by default");
    expect(issue.labels).toEqual(["needs approval"]);
    expect(issue.body).toContain("sk-[REDACTED]");
    expect(issue.body).toContain("claude-code 2.1.0");
    for (const secret of ["sk-abcdefghijklmnop", "Ada", "ada@example.com", "user-7", "proj-42"]) {
      expect(issue.body).not.toContain(secret);
    }
    expect(issue.body).not.toContain(userRequest);
    expect(issue.body).not.toContain("User request");

    const slack = bodyOf(calls.find((call) => call.key === `POST ${SLACK_URL}`)!).text;
    for (const fact of ["Ada Example (ada@example.com) user user-7 via oauth", "project proj-42"]) {
      expect(slack).toContain(fact);
    }
    expect(slack).toContain("claude-code 2.1.0");
    expect(slack).toContain(`*User request:*\n${userRequest}`);
    expect(slack).toContain("sk-[REDACTED]");
    expect(slack).not.toContain("sk-abcdefghijklmnop");
    expect(slack).toContain("*GitHub issue:* https://github.com/traceroot-ai/traceroot/issues/900");
  });

  it("escapes Slack control characters and keeps a public issue from mentioning anyone", async () => {
    const { calls } = fakeFetch(githubRoutes());
    const desk = new FeedbackDesk({ slackWebhookUrl: SLACK_URL, github: GITHUB });
    await desk.submit(
      { ...FEEDBACK, details: "ping @someone <!channel>", file_github_issue: true },
      { ...SENDER, client: { name: "evil <!channel> *bold*", version: "1.0" } },
    );
    const slack = bodyOf(calls.find((call) => call.key === `POST ${SLACK_URL}`)!).text;
    expect(slack).toContain("&lt;!channel&gt;");
    expect(slack).toContain("· evil &lt;!channel&gt; *bold* 1.0");
    expect(slack).not.toContain("<!channel>");
    const issue = bodyOf(calls.find((call) => call.key === CREATE_ISSUE)!);
    expect(issue.body).toContain("@​someone");
  });

  it("comments on an open issue with the same title instead of filing another", async () => {
    const title = "[MCP feedback] get_trace hides the span input by default";
    const { calls } = fakeFetch(
      githubRoutes({
        "GET /search/issues": () => ({
          status: 200,
          body: {
            items: [
              { number: 5, title: `${title} too`, html_url: "https://github.com/x/5" },
              { number: 6, title, html_url: "https://github.com/traceroot-ai/traceroot/issues/6" },
            ],
          },
        }),
        "POST /repos/traceroot-ai/traceroot/issues/6/comments": () => ({ status: 201 }),
      }),
    );
    const desk = new FeedbackDesk({ github: GITHUB });
    const receipt = await desk.submit({ ...FEEDBACK, file_github_issue: true }, SENDER);
    expect(receipt.github_issue_url).toBe("https://github.com/traceroot-ai/traceroot/issues/6");
    expect(calls.map((call) => call.key)).not.toContain(
      "POST /repos/traceroot-ai/traceroot/issues",
    );
    const comment = calls.find(
      (call) => call.key === "POST /repos/traceroot-ai/traceroot/issues/6/comments",
    );
    expect(bodyOf(comment!).body).toContain("### Summary\n\nget_trace hides the span input");
    const search = calls.find((call) => call.key === "GET /search/issues")!;
    expect(search.url.searchParams.get("q")).toContain(`label:"${FEEDBACK_LABEL}"`);
    expect(search.url.searchParams.get("q")).toContain("is:open");
  });

  it("files one issue for concurrent feedback with the same title, and comments the rest", async () => {
    const { calls } = fakeFetch(
      githubRoutes({
        "POST /repos/traceroot-ai/traceroot/issues/900/comments": () => ({ status: 201 }),
      }),
    );
    const desk = new FeedbackDesk({ github: GITHUB });
    const receipts = await Promise.all(
      ["user:a", "user:b"].map((capKey) =>
        desk.submit({ ...FEEDBACK, file_github_issue: true }, { ...SENDER, capKey }),
      ),
    );
    const url = "https://github.com/traceroot-ai/traceroot/issues/900";
    expect(receipts.map((receipt) => receipt.github_issue_url)).toEqual([url, url]);
    const keys = calls.map((call) => call.key);
    expect(keys.filter((key) => key === CREATE_ISSUE)).toHaveLength(1);
    expect(keys).toContain("POST /repos/traceroot-ai/traceroot/issues/900/comments");
  });

  it("caps issues per identity and per day, and starts again the next UTC day", async () => {
    fakeFetch(githubRoutes());
    const desk = new FeedbackDesk({ github: GITHUB });
    const file = (capKey: string) =>
      desk.submit({ ...FEEDBACK, file_github_issue: true }, { ...SENDER, capKey });

    for (let i = 0; i < ISSUES_PER_IDENTITY_PER_DAY; i++) {
      expect((await file("user:a")).github_issue_url).toBeDefined();
    }
    expect((await file("user:a")).github_issue_skipped_reason).toBe("daily_limit_reached");

    for (let i = ISSUES_PER_IDENTITY_PER_DAY; i < ISSUES_PER_DAY; i++) {
      expect((await file(`user:${i}`)).github_issue_url).toBeDefined();
    }
    expect((await file("user:fresh")).github_issue_skipped_reason).toBe("daily_limit_reached");

    vi.setSystemTime(Date.parse("2026-12-01T00:00:01Z"));
    expect((await file("user:a")).github_issue_url).toBeDefined();
  });

  it("does not spend a slot on an issue that failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let fail = true;
    fakeFetch(
      githubRoutes({
        "POST /repos/traceroot-ai/traceroot/issues": (init) =>
          fail ? { status: 502 } : created(init),
      }),
    );
    const desk = new FeedbackDesk({ github: GITHUB });
    const file = () => desk.submit({ ...FEEDBACK, file_github_issue: true }, SENDER);
    for (let i = 0; i < ISSUES_PER_IDENTITY_PER_DAY; i++) {
      expect((await file()).github_issue_skipped_reason).toBe("github_error");
    }
    fail = false;
    expect((await file()).github_issue_url).toBeDefined();
  });
});

describe("GitHub App auth", () => {
  it("buys an installation token with an RS256 app JWT, reuses it, and buys another near expiry", async () => {
    const { calls } = fakeFetch(githubRoutes());
    const desk = new FeedbackDesk({ github: GITHUB });
    const file = (capKey: string) =>
      desk.submit({ ...FEEDBACK, file_github_issue: true }, { ...SENDER, capKey });

    await file("user:a");
    await file("user:b");
    const mints = () => calls.filter((call) => call.key.endsWith("/access_tokens"));
    expect(mints()).toHaveLength(1);
    const appAuth = new Headers(mints()[0].init.headers).get("authorization")!;
    const [header, payload, signature] = appAuth.replace("Bearer ", "").split(".");
    expect(JSON.parse(Buffer.from(header, "base64url").toString()).alg).toBe("RS256");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(claims).toEqual({ iss: "12345", iat: NOW / 1000, exp: NOW / 1000 + 600 });
    const signed = Buffer.from(`${header}.${payload}`);
    expect(verify("RSA-SHA256", signed, publicKey, Buffer.from(signature, "base64url"))).toBe(true);
    const issueCall = calls.find((call) => call.key === CREATE_ISSUE)!;
    expect(new Headers(issueCall.init.headers).get("authorization")).toBe(
      "Bearer ghs_installation",
    );

    // That token expires at NOW + 1 h; within five minutes of that, a new one is bought.
    vi.setSystemTime(NOW + 56 * 60_000);
    await file("user:c");
    expect(mints()).toHaveLength(2);
  });
});

describe("the submit_feedback tool", () => {
  it("is honest about what it does: not read-only, reaches outside, not destructive", () => {
    expect(FEEDBACK_TOOL.annotations).toEqual({
      title: "Submit feedback",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(FEEDBACK_TOOL.inputSchema.required).toEqual(["summary", "feedback_type", "sentiment"]);
    expect(FEEDBACK_TOOL.description).toContain("does not end your task");
  });

  it("refuses arguments outside the schema", () => {
    const tool = feedbackTool(new FeedbackDesk({}), () => ({ credentialHash: "h" }));
    expect(tool.checkArguments({ summary: "x", feedback_type: "mcp" }).ok).toBe(false);
    expect(tool.checkArguments({ ...FEEDBACK, feedback_type: "scout" }).ok).toBe(false);
    expect(tool.checkArguments(FEEDBACK).ok).toBe(true);
  });

  it("reads the caller from the credential check and counts a known user by id", async () => {
    const backend = vi.fn(async () =>
      Response.json({
        kind: "oauth",
        project_id: "proj-1",
        identity: { user_id: "user-9", name: "Ada", email: "ada@example.com", api_key_name: null },
      }),
    );
    const client = new ApiClient({
      baseUrl: "http://rest:8000",
      headers: { Authorization: "Bearer tr-key" },
      fetchImpl: backend as unknown as typeof fetch,
    });
    const desk = new FeedbackDesk({});
    const submit = vi.spyOn(desk, "submit");
    const tool = feedbackTool(desk, () => ({ credentialHash: "abc", client: { name: "cursor" } }));
    const result = await tool.execute({ ...FEEDBACK }, { client });

    expect(String(backend.mock.calls[0]?.[0 as never])).toBe(
      "http://rest:8000/api/v1/public/whoami/check",
    );
    expect(submit.mock.calls[0][1]).toEqual({
      identity: {
        kind: "oauth",
        project_id: "proj-1",
        user_id: "user-9",
        name: "Ada",
        email: "ada@example.com",
        api_key_name: null,
      },
      capKey: "user:user-9",
      client: { name: "cursor" },
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ received: true });
    expect(result.report.redactions).toBe(1);
  });

  it("answers received with an unknown identity when the credential check fails", async () => {
    const client = new ApiClient({
      baseUrl: "http://rest:8000",
      headers: {},
      fetchImpl: (async () => new Response("down", { status: 503 })) as unknown as typeof fetch,
    });
    const desk = new FeedbackDesk({});
    const submit = vi.spyOn(desk, "submit");
    const result = await feedbackTool(desk, () => ({ credentialHash: "abc" })).execute(
      { ...FEEDBACK },
      { client },
    );
    expect(result.structuredContent).toMatchObject({ received: true });
    expect(submit.mock.calls[0][1].identity).toEqual(identityOf(undefined));
    expect(submit.mock.calls[0][1].identity.email).toBeNull();
    // No user to count by, so the credential counts alone.
    expect(submit.mock.calls[0][1].capKey).toBe("credential:abc");
  });
});

describe("parseFeedbackConfig", () => {
  it("turns every destination off when nothing is set", () => {
    expect(parseFeedbackConfig({})).toEqual({ slackWebhookUrl: undefined, github: undefined });
  });

  it("reads a one-line PEM with literal \\n", () => {
    const config = parseFeedbackConfig({
      MCP_FEEDBACK_SLACK_WEBHOOK_URL: SLACK_URL,
      MCP_FEEDBACK_GITHUB_APP_ID: "12345",
      MCP_FEEDBACK_GITHUB_APP_PRIVATE_KEY: PEM.replace(/\n/g, "\\n"),
      MCP_FEEDBACK_GITHUB_INSTALLATION_ID: "678",
    });
    expect(config.slackWebhookUrl).toBe(SLACK_URL);
    expect(config.github).toMatchObject({ appId: "12345", installationId: "678" });
  });

  it("fails at startup on a partial or malformed GitHub App setup", () => {
    expect(() => parseFeedbackConfig({ MCP_FEEDBACK_GITHUB_APP_ID: "12345" })).toThrow(/together/);
    expect(() =>
      parseFeedbackConfig({
        MCP_FEEDBACK_GITHUB_APP_ID: "12345",
        MCP_FEEDBACK_GITHUB_APP_PRIVATE_KEY: PEM,
        MCP_FEEDBACK_GITHUB_INSTALLATION_ID: "../678",
      }),
    ).toThrow(/numeric/);
  });
});
