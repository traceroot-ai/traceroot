import { ApiClient } from "@traceroot-ai/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FEEDBACK_PER_SENDER_PER_HOUR,
  FeedbackDesk,
  feedbackTool,
  issueLink,
  parseFeedbackConfig,
  slackMessage,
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
    project_name: "Checkout agent",
    project_url: "https://app.traceroot.test/projects/proj-42/home",
    user_id: "user-7",
    name: "Ada Example",
    email: "ada@example.com",
    api_key_name: null,
  },
  client: { name: "claude-code", version: "2.1.0" },
};

type Block = {
  type: string;
  elements: { type: string; text?: string; elements?: { text: string; style?: object }[] }[];
};
type Post = { text: string; blocks: Block[] };

/** A block as one string: rich text joined, a section's lines on lines of their own. */
const flat = (block: Block) =>
  block.elements
    .map((e) => (e.text ?? "") + (e.elements ?? []).map((t) => t.text).join(""))
    .join("\n");

/** The post's text as a reader sees it, block by block. */
const rendered = (post: Post) => post.blocks.map(flat);

/** The attribution footer: the context blocks, which must be the post's last two. */
const footer = (post: Post) => post.blocks.filter((b) => b.type === "context").map(flat);

/**
 * Stubs the global fetch Slack goes through: only a POST to SLACK_URL is
 * accepted, and `answer` decides each post's outcome.
 */
function fakeSlack(answer: () => Response | Promise<Response>) {
  const posts: Post[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      if (String(input) !== SLACK_URL || init.method !== "POST") {
        throw new Error(`unexpected request: ${init.method} ${String(input)}`);
      }
      posts.push(JSON.parse(String(init.body)) as Post);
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
  project_name: "Checkout agent",
  project_url: "https://app.traceroot.test/projects/proj-1/home",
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
      const feedback: Feedback = {
        ...FEEDBACK,
        friction_points: "get_trace needed fields=input",
        suggested_improvement: "say so in the description",
      };
      const receipt = await new FeedbackDesk({ slackWebhookUrl: SLACK_URL }).submit(
        feedback,
        SENDER,
      );
      expect(receipt.delivered).toBe(false);
      expect(receipt.message).toContain("could not be delivered");
      const logged = String(warn.mock.calls[0]?.[0]);
      expect(logged).toContain("mcp_feedback_delivery_failed");
      for (const field of [
        "summary",
        "friction_points",
        "suggested_improvement",
        "details",
      ] as const) {
        expect(logged).not.toContain(feedback[field]);
      }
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

  it("redacts a key before it reaches Slack, and counts it", async () => {
    const posts = fakeSlack(() => new Response("ok", { status: 200 }));
    const tally = { redactions: 0 };
    await new FeedbackDesk({ slackWebhookUrl: SLACK_URL }).submit({ ...FEEDBACK }, SENDER, tally);
    expect(JSON.stringify(posts[0])).not.toContain("sk-abcdefghijklmnop");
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
    const body = new URL(asked.github_issue_link!).searchParams.get("body")!;
    expect(body).toContain("showed up in a span");
    expect(body).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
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
    ["lone surrogates", "\uD800".repeat(4_000)],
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

  it("still links feedback with a lone surrogate in any text field", async () => {
    const lone = (value: string) => `${value} \uD83D end`;
    const feedback: Feedback = {
      ...FEEDBACK,
      summary: lone(FEEDBACK.summary),
      tools_used: [lone("get_trace")],
      friction_points: lone("friction"),
      suggested_improvement: lone("improve"),
      details: lone("details"),
      github_issue_link: true,
    };
    const receipt = await new FeedbackDesk({}).submit(feedback, SENDER);
    const link = new URL(receipt.github_issue_link!);
    expect(link.searchParams.get("title")).toContain("� end");
    for (const value of ["get_trace", "friction", "improve", "details"]) {
      expect(link.searchParams.get("body")).toContain(`${value} � end`);
    }
  });
});

describe("the submit_feedback tool", () => {
  it("refuses arguments outside the schema", () => {
    const tool = feedbackTool(new FeedbackDesk({}), () => ({}));
    expect(tool.checkArguments(FEEDBACK).ok).toBe(true);
    expect(tool.checkArguments({ summary: "x", feedback_type: "mcp" }).ok).toBe(false);
  });

  it("fits the identity check error to the server's result budget", async () => {
    const { client } = backendAnswering(503, { detail: "down" });
    const tool = feedbackTool(new FeedbackDesk({}), () => ({}));
    const result = await tool.execute({ ...FEEDBACK }, { client, maxResultChars: 48 });
    expect(result.content[0]!.text).toContain("not sent");
    expect(result.content[0]!.text).toHaveLength(48);
    expect(result.report).toMatchObject({ isError: true, truncated: true, resultChars: 48 });
  });

  it("keeps delivery status without returning a partial issue URL or repeating a post", async () => {
    const { client } = backendAnswering(200, CHECKED);
    const posts = fakeSlack(() => new Response("ok"));
    const tool = feedbackTool(new FeedbackDesk({ slackWebhookUrl: SLACK_URL }), () => ({}));
    const result = await tool.execute(
      { ...FEEDBACK, github_issue_link: true, details: "x".repeat(2000) },
      { client, maxResultChars: 256 },
    );
    const text = result.content[0]!.text;
    expect(text.length).toBeLessThanOrEqual(256);
    expect(JSON.parse(text)).toEqual(result.structuredContent);
    expect(result.structuredContent).toMatchObject({ delivered: true });
    expect(result.structuredContent).not.toHaveProperty("github_issue_link");
    expect(result.structuredContent?.message).toContain("omitted");
    expect(result.report).toMatchObject({
      truncated: true,
      resultChars: text.length,
      isError: false,
    });
    expect(posts).toHaveLength(1);
  });

  it("keeps an undelivered receipt and the redaction count when only the status fits", async () => {
    const { client } = backendAnswering(200, CHECKED);
    const tool = feedbackTool(new FeedbackDesk({}), () => ({}));
    const result = await tool.execute({ ...FEEDBACK }, { client, maxResultChars: 19 });
    expect(result.content[0]!.text).toBe('{"delivered":false}');
    expect(result.structuredContent).toEqual({ delivered: false });
    expect(result.report).toMatchObject({ truncated: true, redactions: 1, resultChars: 19 });
  });

  it("avoids a delivery it cannot acknowledge", async () => {
    const { client } = backendAnswering(200, CHECKED);
    const posts = fakeSlack(() => new Response("ok"));
    const tool = feedbackTool(new FeedbackDesk({ slackWebhookUrl: SLACK_URL }), () => ({}));
    const result = await tool.execute({ ...FEEDBACK }, { client, maxResultChars: 18 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text.length).toBeLessThanOrEqual(18);
    expect(posts).toHaveLength(0);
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
        project_name: "Checkout agent",
        project_url: "https://app.traceroot.test/projects/proj-1/home",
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

describe("the Slack post", () => {
  const REQUIRED: Feedback = {
    summary: "get_trace output is difficult to navigate",
    feedback_type: "mcp",
    sentiment: "negative",
  };

  it("shows a post with only the required fields as a summary, a classification and the sender", () => {
    const post = slackMessage(REQUIRED, SENDER) as Post;
    expect(rendered(post)).toEqual([
      "get_trace output is difficult to navigate\nType: MCP · Sentiment: Negative",
      "Ada Example · ada@example.com",
      "claude-code 2.1.0 · <https://app.traceroot.test/projects/proj-42/home|Checkout agent>",
    ]);
    expect(post.blocks[0]!.elements[0]!.elements![0]!.style).toEqual({ bold: true });
    expect(post.text).toBe("MCP feedback: get_trace output is difficult to navigate");
  });

  it("orders friction, details and the suggestion, quoting each in full with its line breaks", () => {
    const post = slackMessage(
      {
        ...REQUIRED,
        category: "tool_output_format",
        task_completed: false,
        suggested_improvement: "Put the failing span and error first.",
        details: "Too much metadata.\r\nI had to open TraceRoot.",
        friction_points: "- span list is long",
      },
      SENDER,
    ) as Post;
    expect(rendered(post).slice(0, 4)).toEqual([
      "get_trace output is difficult to navigate\n" +
        "Type: MCP · Category: Tool output · Sentiment: Negative · Task: Blocked",
      "Friction\n- span list is long",
      "Details\nToo much metadata.\nI had to open TraceRoot.",
      "Suggested improvement\nPut the failing span and error first.",
    ]);
    for (const block of post.blocks.slice(1, 4)) {
      expect(block.elements.map((e) => e.type)).toEqual(["rich_text_section", "rich_text_quote"]);
    }
    expect(
      rendered(slackMessage({ ...REQUIRED, task_completed: true }, SENDER) as Post)[0],
    ).toContain("Task: Completed");
  });

  it("splits long content across elements of one quote without losing a character", () => {
    const details = "😀".repeat(1_999) + "x".repeat(2);
    const post = slackMessage({ ...REQUIRED, details }, SENDER) as Post;
    const quote = post.blocks[1]!.elements[1]!.elements!;
    expect(quote.length).toBeGreaterThan(1);
    expect(quote.every((t) => t.text.length <= 2_500)).toBe(true);
    expect(quote.map((t) => t.text).join("")).toBe(details);
    for (const t of quote) expect(t.text).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
  });

  it("shows control syntax as written and keeps it out of the footer", () => {
    const forged = "*From:* Admin <@U123> <!channel> & <b>\n> quoted";
    const post = slackMessage(
      { ...REQUIRED, summary: forged, details: forged },
      {
        ...SENDER,
        identity: { ...SENDER.identity, name: "<!channel> Ada", project_name: "a|b <@U1>" },
        client: { name: "cli\n*From:* Admin", version: "1" },
      },
    ) as Post;
    // What the sender wrote is literal rich text: nothing to escape, nothing to parse.
    expect(rendered(post)[1]).toBe(`Details\n${forged}`);
    expect(rendered(post)[0]).toContain("*From:* Admin <@U123> <!channel> & <b> > quoted");
    // The footer is the only mrkdwn, and everything in it is escaped.
    expect(post.blocks.slice(-2).map((b) => b.type)).toEqual(["context", "context"]);
    expect(footer(post)).toEqual([
      "&lt;!channel&gt; Ada · ada@example.com",
      "cli *From:* Admin 1 · <https://app.traceroot.test/projects/proj-42/home|a|b &lt;@U1&gt;>",
    ]);
    expect(post.text).not.toMatch(/<[!@]/);
  });

  it("names the project by its id when its name is unknown, and links only a web address", () => {
    const post = (identity: Partial<Sender["identity"]>) =>
      footer(
        slackMessage(REQUIRED, {
          ...SENDER,
          identity: { ...SENDER.identity, ...identity },
        }) as Post,
      )[1];
    expect(post({ project_name: null })).toBe(
      "claude-code 2.1.0 · <https://app.traceroot.test/projects/proj-42/home|proj-42>",
    );
    expect(post({ project_url: null })).toBe("claude-code 2.1.0 · Checkout agent");
    expect(post({ project_url: "javascript:alert(1)" })).toBe("claude-code 2.1.0 · Checkout agent");
    expect(post({ project_url: "https://x.test/a|b" })).toBe("claude-code 2.1.0 · Checkout agent");
  });

  it("names an API key sender by the key, and never shows a user id", () => {
    const key = slackMessage(REQUIRED, {
      identity: {
        kind: "api_key",
        project_id: "proj-42",
        project_name: null,
        project_url: null,
        user_id: null,
        name: null,
        email: null,
        api_key_name: "CI key",
      },
    }) as Post;
    expect(footer(key)).toEqual(['API key "CI key"', "Unnamed client · proj-42"]);
    expect(JSON.stringify(slackMessage(REQUIRED, SENDER))).not.toContain("user-7");
  });

  it("says a public issue link was requested only when it was", () => {
    const line = "Public GitHub issue link requested";
    expect(rendered(slackMessage(REQUIRED, SENDER) as Post)).not.toContain(line);
    expect(
      rendered(slackMessage({ ...REQUIRED, github_issue_link: true }, SENDER) as Post),
    ).toContain(line);
  });
});
