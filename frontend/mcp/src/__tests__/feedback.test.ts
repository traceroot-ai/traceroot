import { ApiClient } from "@traceroot-ai/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FEEDBACK_TOOL,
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

/** Stubs the global fetch Slack goes through; `answer` decides each post's outcome. */
function fakeSlack(answer: () => Response | Promise<Response>) {
  const posts: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: string | URL | Request, init: RequestInit = {}) => {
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("submit_feedback delivery", () => {
  it("says nothing was sent when no channel is set up", async () => {
    const receipt = await new FeedbackDesk({}).submit({ ...FEEDBACK }, SENDER);
    expect(receipt.delivered).toBe(false);
    expect(receipt.message).toContain("no feedback channel set up");
    expect(receipt.message).not.toContain("will read");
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
  ])("says it was not delivered when Slack %s", async (_name, answer) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fakeSlack(answer);
    const receipt = await new FeedbackDesk({ slackWebhookUrl: SLACK_URL }).submit(
      { ...FEEDBACK },
      SENDER,
    );
    expect(receipt.delivered).toBe(false);
    expect(receipt.message).toContain("could not be delivered");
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
    expect(asked.github_issue_link).toMatch(
      /^https:\/\/github\.com\/traceroot-ai\/traceroot\/issues\/new\?/,
    );
    expect(asked.message).toContain("submit themselves");
    // Only Slack was called: no GitHub API.
    expect(posts).toHaveLength(2);
  });
});

describe("issueLink", () => {
  it("prefills the feedback, never who sent it or their project, with no mentions", () => {
    const link = new URL(issueLink({ ...FEEDBACK, details: "ping @octocat" }, SENDER));
    const title = link.searchParams.get("title")!;
    const body = link.searchParams.get("body")!;
    expect(title).toBe("[MCP feedback] get_trace hides the span input by default");
    expect(body).toContain("get_trace hides the span input");
    expect(body).toContain("claude-code 2.1.0");
    for (const secret of ["Ada", "ada@example.com", "proj-42", "user-7"]) {
      expect(body).not.toContain(secret);
    }
    expect(body).not.toContain("@octocat");
  });

  it("keeps the link short enough for GitHub", () => {
    const link = issueLink({ ...FEEDBACK, details: "x".repeat(20_000) }, SENDER);
    expect(link.length).toBeLessThan(16_000);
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
    expect(FEEDBACK_TOOL.description).toContain("only when the user asks");
    expect(FEEDBACK_TOOL.description).toContain("does not end your task");
  });

  it("takes no user request and no request to file an issue", () => {
    const tool = feedbackTool(new FeedbackDesk({}), () => ({}));
    expect(tool.checkArguments(FEEDBACK).ok).toBe(true);
    expect(tool.checkArguments({ ...FEEDBACK, user_request: "x" }).ok).toBe(false);
    expect(tool.checkArguments({ ...FEEDBACK, file_github_issue: true }).ok).toBe(false);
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
