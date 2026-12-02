import { ApiClient } from "@traceroot-ai/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FEEDBACK_PER_SENDER_PER_HOUR,
  FeedbackDesk,
  feedbackTool,
  issueLink,
  parseFeedbackConfig,
  type Feedback,
  type Sender,
} from "../feedback.js";

const SLACK_URL = "https://hooks.slack.test/services/x";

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
  client: { name: "claude-code", version: "2.1.0" },
};

/**
 * Stubs the global fetch Slack goes through: only a POST to SLACK_URL is
 * accepted, and `answer` decides each post's outcome.
 */
function fakeSlack(answer: () => Response | Promise<Response>) {
  const posts: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      if (String(input) !== SLACK_URL || init.method !== "POST") {
        throw new Error(`unexpected request: ${init.method} ${String(input)}`);
      }
      posts.push(JSON.parse(String(init.body)).text as string);
      return answer();
    }),
  );
  return posts;
}

/** A rest client whose credential check answers `body` with `status`. */
function backendAnswering(status: number, body: unknown) {
  const calls: string[] = [];
  const client = new ApiClient({
    baseUrl: "http://rest:8000",
    headers: { Authorization: "Bearer tr-key" },
    fetchImpl: (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch,
  });
  return { client, calls };
}

const CHECKED = {
  kind: "oauth",
  project_id: "proj-1",
  identity: { user_id: "user-9", name: "Ada", email: "ada@example.com", api_key_name: null },
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("submit_feedback delivery", () => {
  it("says nothing was sent when no channel is set up", async () => {
    const receipt = await new FeedbackDesk({}).submit({ ...FEEDBACK }, SENDER);
    expect(receipt.delivered).toBe(false);
    expect(receipt.message).toContain("no feedback channel set up");
  });

  it("says it was sent only when Slack accepted it", async () => {
    fakeSlack(() => new Response("ok", { status: 200 }));
    const receipt = await new FeedbackDesk({ slackWebhookUrl: SLACK_URL }).submit(
      { ...FEEDBACK },
      SENDER,
    );
    expect(receipt).toMatchObject({ delivered: true });
    expect(receipt.message).toContain("Sent to the TraceRoot team.");
  });

  it.each([
    ["refuses it", () => new Response("no", { status: 500 })],
    [
      "cannot be reached",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])(
    "says it was not delivered when Slack %s, and logs no feedback text",
    async (_name, answer) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      fakeSlack(answer);
      const receipt = await new FeedbackDesk({ slackWebhookUrl: SLACK_URL }).submit(
        { ...FEEDBACK },
        SENDER,
      );
      expect(receipt.delivered).toBe(false);
      expect(receipt.message).toContain("could not be delivered");
      const logged = String(warn.mock.calls[0]?.[0]);
      expect(logged).toContain("mcp_feedback_delivery_failed");
      expect(logged).not.toContain(FEEDBACK.summary);
    },
  );

  it("caps each sender's deliveries an hour, and says so", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-02T10:00:00Z"));
    const posts = fakeSlack(() => new Response("ok", { status: 200 }));
    const desk = new FeedbackDesk({ slackWebhookUrl: SLACK_URL });
    for (let i = 0; i < FEEDBACK_PER_SENDER_PER_HOUR; i++) {
      expect((await desk.submit({ ...FEEDBACK }, SENDER)).delivered).toBe(true);
    }
    const over = await desk.submit({ ...FEEDBACK }, SENDER);
    expect(over.delivered).toBe(false);
    expect(over.message).toContain("limit");
    expect(posts).toHaveLength(FEEDBACK_PER_SENDER_PER_HOUR);

    // Another user is not affected, and the next hour starts again.
    const other = { ...SENDER, identity: { ...SENDER.identity, user_id: "user-8" } };
    expect((await desk.submit({ ...FEEDBACK }, other)).delivered).toBe(true);
    vi.setSystemTime(Date.parse("2026-12-02T11:00:00Z"));
    expect((await desk.submit({ ...FEEDBACK }, SENDER)).delivered).toBe(true);
  });

  it("quotes what the sender wrote, so it cannot pass for the post's own fields", async () => {
    const posts = fakeSlack(() => new Response("ok", { status: 200 }));
    await new FeedbackDesk({ slackWebhookUrl: SLACK_URL }).submit(
      {
        ...FEEDBACK,
        summary: "fine\n*From:* Admin · project prod",
        details: "ok\n*From:* Admin",
        tools_used: ["get_trace\n*From:* Admin"],
      },
      SENDER,
    );
    const lines = posts[0]!.split("\n");
    expect(lines.filter((line) => line.startsWith("*From:*"))).toEqual([
      expect.stringContaining("Ada Example"),
    ]);
    expect(lines).toContain("> *From:* Admin · project prod");
  });

  it("keeps a client name with line breaks on one line, in Slack and in the issue", async () => {
    const posts = fakeSlack(() => new Response("ok", { status: 200 }));
    const forged = { ...SENDER, client: { name: "cli\n*From:* Admin", version: "1" } };
    await new FeedbackDesk({ slackWebhookUrl: SLACK_URL }).submit({ ...FEEDBACK }, forged);
    const lines = posts[0]!.split("\n");
    expect(lines.filter((line) => line.startsWith("*From:*"))).toHaveLength(1);
    expect(lines.find((line) => line.startsWith("*From:*"))).toContain("cli *From:* Admin 1");

    const body = new URL(issueLink({ ...FEEDBACK }, forged).url).searchParams.get("body")!;
    expect(body).toContain("by cli *From:* Admin 1.");
  });

  it("puts who sent it in Slack, redacts a key, and escapes Slack control characters", async () => {
    const posts = fakeSlack(() => new Response("ok", { status: 200 }));
    const tally = { redactions: 0 };
    await new FeedbackDesk({ slackWebhookUrl: SLACK_URL }).submit(
      { ...FEEDBACK, summary: "<!channel> & <@U123>" },
      SENDER,
      tally,
    );
    const post = posts[0]!;
    expect(post).toContain("Ada Example (ada@example.com)");
    expect(post).toContain("project proj-42");
    expect(post).not.toContain("sk-abcdefghijklmnop");
    expect(post).not.toContain("<!channel>");
    expect(tally.redactions).toBe(1);
  });

  it("never files an issue itself: it returns a prefilled link only when asked", async () => {
    const posts = fakeSlack(() => new Response("ok", { status: 200 }));
    const desk = new FeedbackDesk({ slackWebhookUrl: SLACK_URL });

    const plain = await desk.submit({ ...FEEDBACK }, SENDER);
    expect(plain.github_issue_link).toBeUndefined();

    const asked = await desk.submit({ ...FEEDBACK, github_issue_link: true }, SENDER);
    expect(asked.delivered).toBe(true);
    expect(asked.github_issue_link).toMatch(
      /^https:\/\/github\.com\/traceroot-ai\/traceroot\/issues\/new\?/,
    );
    expect(asked.message).toContain("submit themselves");
    expect(posts).toHaveLength(2);
  });
});

describe("issueLink", () => {
  it("prefills the feedback, never who sent it or their project, with no mentions", () => {
    const link = new URL(
      issueLink({ ...FEEDBACK, summary: "@octocat get_trace hides the span input" }, SENDER).url,
    );
    const title = link.searchParams.get("title")!;
    const body = link.searchParams.get("body")!;
    expect(title).toBe("[MCP feedback] @\u200boctocat get_trace hides the span input");
    expect(body).toContain("get_trace hides the span input");
    expect(body).toContain("claude-code 2.1.0");
    for (const secret of ["Ada", "ada@example.com", "proj-42", "user-7"]) {
      expect(body).not.toContain(secret);
    }
    expect(body).not.toContain("@octocat");
  });

  it.each([
    ["plain text", "x".repeat(20_000)],
    ["markdown", "**[a](b)** `c` # ".repeat(1_200)],
    ["CJK text", "反馈".repeat(4_000)],
    ["emoji", "😀".repeat(4_000)],
  ])("cuts %s too long for the link by its encoded length, and says so", async (_name, details) => {
    const long = { ...FEEDBACK, details };
    const { url, cut } = issueLink(long, SENDER);
    expect(cut).toBe(true);
    expect(url.length).toBeLessThan(8_500);
    expect(new URL(url).searchParams.get("body")).toContain("add the rest before submitting");
    expect(issueLink({ ...FEEDBACK }, SENDER).cut).toBe(false);

    const receipt = await new FeedbackDesk({}).submit({ ...long, github_issue_link: true }, SENDER);
    expect(receipt.message).toContain("tell the user to add the rest");
  });
});

describe("the submit_feedback tool", () => {
  it("refuses arguments outside the schema", () => {
    const tool = feedbackTool(new FeedbackDesk({}), () => ({}));
    expect(tool.checkArguments(FEEDBACK).ok).toBe(true);
    expect(tool.checkArguments({ summary: "x", feedback_type: "mcp" }).ok).toBe(false);
  });

  it("sends with the caller the credential check names", async () => {
    const { client, calls } = backendAnswering(200, CHECKED);
    const desk = new FeedbackDesk({});
    const submit = vi.spyOn(desk, "submit");
    const result = await feedbackTool(desk, () => ({ client: { name: "cursor" } })).execute(
      { ...FEEDBACK },
      { client },
    );

    expect(calls[0]).toBe("http://rest:8000/api/v1/public/whoami/check");
    expect(submit.mock.calls[0]![1]).toEqual({
      identity: {
        kind: "oauth",
        project_id: "proj-1",
        user_id: "user-9",
        name: "Ada",
        email: "ada@example.com",
        api_key_name: null,
      },
      client: { name: "cursor" },
    });
    expect(result.isError).toBeUndefined();
    expect(result.report.redactions).toBe(1);
  });

  it.each([
    ["the credential check is down", 503, { detail: "down" }],
    ["the credential is refused", 401, { detail: "Invalid token" }],
    ["the check names no project", 403, { detail: "No access" }],
    ["the answer names no caller", 200, {}],
  ])("sends nothing when %s", async (_name, status, body) => {
    const { client } = backendAnswering(status, body);
    const desk = new FeedbackDesk({ slackWebhookUrl: SLACK_URL });
    const submit = vi.spyOn(desk, "submit");
    const posts = fakeSlack(() => new Response("ok", { status: 200 }));

    const result = await feedbackTool(desk, () => ({})).execute({ ...FEEDBACK }, { client });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("not sent");
    expect(submit).not.toHaveBeenCalled();
    expect(posts).toHaveLength(0);
  });
});

describe("parseFeedbackConfig", () => {
  it("turns Slack off when it is not set", () => {
    expect(parseFeedbackConfig({})).toEqual({ slackWebhookUrl: undefined });
    expect(parseFeedbackConfig({ MCP_FEEDBACK_SLACK_WEBHOOK_URL: "  " })).toEqual({
      slackWebhookUrl: undefined,
    });
  });

  it("reads the webhook", () => {
    expect(parseFeedbackConfig({ MCP_FEEDBACK_SLACK_WEBHOOK_URL: SLACK_URL })).toEqual({
      slackWebhookUrl: SLACK_URL,
    });
  });
});
