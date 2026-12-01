/**
 * `submit_feedback`: a tool this server implements itself (not a registry
 * tool) that sends an assistant's feedback to the TraceRoot team. Every
 * destination is best effort, so the call always answers `received: true`:
 *
 * - Slack (MCP_FEEDBACK_SLACK_WEBHOOK_URL): every submission, with who sent
 *   it (identity, project, client).
 * - GitHub (MCP_FEEDBACK_GITHUB_*): a public issue, only when the caller sets
 *   `file_github_issue`, labelled for triage, with no identity, project or
 *   `user_request` in it.
 *
 * Free text goes through the same credential redaction as tool results before
 * it goes anywhere.
 */
import type { ApiClient, InputSchema, ToolAnnotations } from "@traceroot-ai/tools";
import { escapeMrkdwn } from "@traceroot/slack/block-kit";
import { PROBE_PATH } from "./credential-check.js";
import { GitHubIssues, parseGitHubAppConfig, type GitHubAppConfig } from "./github-issues.js";
import type { RedactionTally } from "@traceroot/core/capture-policy";
import { REDACTED_KEYS_FIELD, redactCredentials } from "./redaction.js";
import type { McpTool, McpToolResult } from "./tool.js";
import { argumentChecker } from "./validate.js";

export const FEEDBACK_TOOL_NAME = "submit_feedback";

/**
 * GitHub issues a day (UTC), per identity and in total. Held in memory, so
 * each server process counts its own and a restart starts again from zero.
 * Slack is not capped.
 */
export const ISSUES_PER_IDENTITY_PER_DAY = 3;
export const ISSUES_PER_DAY = 30;

const SLACK_TIMEOUT_MS = 5_000;

const FEEDBACK_TYPES = ["mcp", "product", "docs", "other"];
const SENTIMENTS = ["positive", "neutral", "negative", "mixed"];
const CATEGORIES = [
  "tool_correctness",
  "tool_description",
  "tool_input_schema",
  "tool_output_format",
  "missing_tool",
  "instructions_clarity",
  "performance",
  "error_message",
  "other",
];

/** The free-text fields, in the order they are shown, with their headings. */
const TEXT_FIELDS = [
  ["friction_points", "Friction points"],
  ["suggested_improvement", "Suggested improvement"],
  ["user_request", "User request"],
  ["details", "Details"],
] as const;

const text = (description: string, maxLength: number) => ({
  type: "string",
  minLength: 1,
  maxLength,
  description,
});

const INPUT_SCHEMA: InputSchema = {
  type: "object",
  properties: {
    summary: text(
      'One sentence that captures the feedback, e.g. "get_trace descriptions do not say which fields value returns the span input".',
      200,
    ),
    feedback_type: {
      type: "string",
      enum: FEEDBACK_TYPES,
      description:
        '"mcp" for this MCP server (a tool, its input schema, its output, an error, the server instructions); "product" for TraceRoot itself; "docs" for the documentation; "other" for anything else.',
    },
    sentiment: {
      type: "string",
      enum: SENTIMENTS,
      description:
        '"negative" for something broken or blocking, "mixed" for mostly fine with a concrete problem, "neutral" for a suggestion, "positive" for something that worked well. Praise is as welcome as problems.',
    },
    category: {
      type: "string",
      enum: CATEGORIES,
      description: 'For feedback_type "mcp" only: the main theme. Leave out for other types.',
    },
    task_completed: {
      type: "boolean",
      description: "Whether you could finish the user's task. false is as useful as true.",
    },
    tools_used: {
      type: "array",
      items: { type: "string", maxLength: 100 },
      maxItems: 50,
      description: "The tools of this server you called for the task, by name.",
    },
    friction_points: text(
      "Short bullet points on what was confusing, broken, slow or missing. Quote the tool, parameter or error text.",
      2000,
    ),
    suggested_improvement: text(
      "The one concrete change that would help most, if you can name one.",
      2000,
    ),
    user_request: text(
      "A short paraphrase of what the user asked for, with no names, personal data or trace contents. Sent to the TraceRoot team only, never in a public issue.",
      1000,
    ),
    details: text("Anything else that helps, as short bullet points.", 4000),
    file_github_issue: {
      type: "boolean",
      default: false,
      description:
        "Also file the feedback as a PUBLIC GitHub issue in traceroot-ai/traceroot. Set true only when the user asked for an issue, or after you showed the user the exact issue text and they agreed. The issue carries the feedback fields except user_request, and never who sent it.",
    },
  },
  required: ["summary", "feedback_type", "sentiment"],
  additionalProperties: false,
};

/** What an assistant sees of the tool; the same object the surface snapshot pins. */
export const FEEDBACK_TOOL = {
  name: FEEDBACK_TOOL_NAME,
  title: "Submit feedback",
  description:
    "Send feedback to the TraceRoot team about this MCP server (a tool, its input schema, its output, an error, or the server instructions), the product or the docs. " +
    "Use it when something got in your way, was missing or wrong, or worked well, or when the user asks you to send feedback. " +
    "Keep summary to one sentence and the other text fields to short bullet points, quoting the tool name, parameter or error text where you can; leave out personal data and trace contents. " +
    "It changes nothing in the project. Submitting feedback does not end your task: keep going with the other tools.",
  inputSchema: INPUT_SCHEMA,
  // Not read-only: it posts outside TraceRoot (Slack, and a GitHub issue on request).
  annotations: {
    title: "Submit feedback",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  } satisfies ToolAnnotations & { idempotentHint: boolean },
} as const;

export interface Feedback {
  summary: string;
  feedback_type: string;
  sentiment: string;
  category?: string;
  task_completed?: boolean;
  tools_used?: string[];
  friction_points?: string;
  suggested_improvement?: string;
  user_request?: string;
  details?: string;
  file_github_issue?: boolean;
}

/** Who sent feedback, per the backend's credential check. Unknown fields are null. */
export interface Identity {
  kind: string | null;
  project_id: string | null;
  user_id: string | null;
  name: string | null;
  email: string | null;
  api_key_name: string | null;
}

export interface Sender {
  identity: Identity;
  /** Counts this sender's issues: the user when known, else the credential's hash. */
  capKey: string;
  client?: { name?: string; version?: string };
}

export type IssueSkippedReason = "github_not_configured" | "daily_limit_reached" | "github_error";

export interface FeedbackReceipt {
  received: true;
  github_issue_url?: string;
  github_issue_skipped_reason?: IssueSkippedReason;
  message: string;
}

export interface FeedbackConfig {
  slackWebhookUrl?: string;
  github?: GitHubAppConfig;
}

/** The feedback destinations from the environment; unset ones are off. */
export function parseFeedbackConfig(
  env: Readonly<Record<string, string | undefined>>,
): FeedbackConfig {
  return {
    slackWebhookUrl: env.MCP_FEEDBACK_SLACK_WEBHOOK_URL?.trim() || undefined,
    github: parseGitHubAppConfig(env),
  };
}

const RECEIVED =
  "Thanks, the TraceRoot team will read this feedback. Submitting feedback does not end your task: keep going and finish the user's request with the other tools.";

/** The per-day GitHub issue counts. Counting is synchronous, so two calls cannot both take the last slot. */
class DailyIssueCaps {
  private day = "";
  private total = 0;
  private readonly perSender = new Map<string, number>();

  take(key: string): boolean {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.total = 0;
      this.perSender.clear();
    }
    const mine = this.perSender.get(key) ?? 0;
    if (this.total >= ISSUES_PER_DAY || mine >= ISSUES_PER_IDENTITY_PER_DAY) return false;
    this.total += 1;
    this.perSender.set(key, mine + 1);
    return true;
  }

  /** Give back a slot whose issue was not filed. */
  release(key: string): void {
    this.total = Math.max(0, this.total - 1);
    this.perSender.set(key, Math.max(0, (this.perSender.get(key) ?? 1) - 1));
  }
}

/**
 * Delivers feedback. One per process: it holds the issue caps and the cached
 * GitHub token, so it outlives the per-request servers.
 */
export class FeedbackDesk {
  private readonly github?: GitHubIssues;
  private readonly caps = new DailyIssueCaps();

  constructor(private readonly config: FeedbackConfig) {
    if (config.github) this.github = new GitHubIssues(config.github);
  }

  /** Never throws: a destination that fails is logged and skipped. */
  async submit(
    feedback: Feedback,
    sender: Sender,
    tally?: RedactionTally,
  ): Promise<FeedbackReceipt> {
    const clean = redactFeedback(feedback, tally);
    const receipt: FeedbackReceipt = { received: true, message: RECEIVED };
    if (clean.file_github_issue) {
      const filed = await this.fileIssue(clean, sender);
      if (filed.url) receipt.github_issue_url = filed.url;
      else receipt.github_issue_skipped_reason = filed.skipped;
    }
    await this.postSlack(clean, sender, receipt);
    return receipt;
  }

  private async fileIssue(
    feedback: Feedback,
    sender: Sender,
  ): Promise<
    { url: string; skipped?: undefined } | { url?: undefined; skipped: IssueSkippedReason }
  > {
    if (!this.github) return { skipped: "github_not_configured" };
    if (!this.caps.take(sender.capKey)) return { skipped: "daily_limit_reached" };
    try {
      return {
        url: await this.github.fileOrComment(issueTitle(feedback), issueBody(feedback, sender)),
      };
    } catch (error) {
      this.caps.release(sender.capKey);
      logFailure("github", error, feedback);
      return { skipped: "github_error" };
    }
  }

  private async postSlack(feedback: Feedback, sender: Sender, receipt: FeedbackReceipt) {
    const url = this.config.slackWebhookUrl;
    if (!url) return;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: slackText(feedback, sender, receipt) }),
        signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) throw new Error(`status ${response.status}`);
    } catch (error) {
      logFailure("slack", error, feedback);
    }
  }
}

/** Enough to tell which feedback was lost, without who sent it. */
function logFailure(destination: string, error: unknown, feedback: Feedback) {
  console.warn(
    JSON.stringify({
      event: "mcp_feedback_delivery_failed",
      destination,
      error: error instanceof Error ? error.message : String(error),
      summary: feedback.summary,
    }),
  );
}

/** Every free-text field through the credential redaction, counting into `tally`. */
export function redactFeedback(feedback: Feedback, tally?: RedactionTally): Feedback {
  // The listing of what was redacted is for a model reading a result, not for a person.
  const { [REDACTED_KEYS_FIELD]: _listing, ...clean } = redactCredentials(
    feedback,
    tally,
  ) as Feedback & Record<typeof REDACTED_KEYS_FIELD, unknown>;
  return clean;
}

/** The fields of the backend's credential check that name the caller; null when unknown. */
export function identityOf(body: unknown): Identity {
  const record = (value: unknown) =>
    value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const str = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
  const top = record(body);
  const who = record(top.identity);
  return {
    kind: str(top.kind),
    project_id: str(top.project_id),
    user_id: str(who.user_id),
    name: str(who.name),
    email: str(who.email),
    api_key_name: str(who.api_key_name),
  };
}

export const UNKNOWN_IDENTITY: Identity = identityOf(undefined);

/** The caller's identity from the credential check; all null when it cannot be read. */
async function lookUpIdentity(client: ApiClient, signal?: AbortSignal): Promise<Identity> {
  try {
    return identityOf(await client.request("get", PROBE_PATH, { signal }));
  } catch {
    return UNKNOWN_IDENTITY;
  }
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

export function issueTitle(feedback: Feedback): string {
  return `[MCP feedback] ${oneLine(feedback.summary)}`;
}

// A public issue must not notify anyone a caller names: "@x" gets a zero-width space.
const noMentions = (value: string) => value.replace(/@(?=[A-Za-z0-9])/g, "@​");

const clientLabel = (client: Sender["client"]) =>
  client?.name ? [client.name, client.version].filter(Boolean).join(" ") : "an unnamed client";

/** The public issue: the feedback and the assistant, never who sent it, their project or their request. */
export function issueBody(feedback: Feedback, sender: Pick<Sender, "client">): string {
  const facts = [
    `**Type:** ${feedback.feedback_type}`,
    `**Sentiment:** ${feedback.sentiment}`,
    feedback.category && `**Category:** ${feedback.category}`,
    feedback.task_completed !== undefined &&
      `**Task completed:** ${feedback.task_completed ? "yes" : "no"}`,
    feedback.tools_used?.length && `**Tools used:** ${feedback.tools_used.join(", ")}`,
  ].filter(Boolean);
  const sections = [
    `### Summary\n\n${feedback.summary}`,
    // user_request stays out: what the user asked for describes their own work.
    ...TEXT_FIELDS.filter(([field]) => feedback[field] && field !== "user_request").map(
      ([field, heading]) => `### ${heading}\n\n${feedback[field]}`,
    ),
  ];
  const footer = `Sent through the TraceRoot MCP server by ${clientLabel(sender.client)}.`;
  return noMentions([facts.join(" · "), ...sections, footer].join("\n\n"));
}

/** The Slack post: everything, including who sent it. */
export function slackText(feedback: Feedback, sender: Sender, receipt: FeedbackReceipt): string {
  const e = escapeMrkdwn;
  const { identity } = sender;
  const who =
    [
      identity.name,
      identity.email && `(${identity.email})`,
      identity.api_key_name && `API key "${identity.api_key_name}"`,
      identity.user_id && `user ${identity.user_id}`,
      identity.kind && `via ${identity.kind}`,
    ]
      .filter(Boolean)
      .join(" ") || "unknown sender";
  const lines = [
    `*MCP feedback* · ${feedback.feedback_type} · ${feedback.sentiment}` +
      (feedback.category ? ` · ${feedback.category}` : ""),
    `> ${e(feedback.summary)}`,
    `*From:* ${e(who)} · project ${e(identity.project_id ?? "unknown")} · ${e(clientLabel(sender.client))}`,
    feedback.task_completed !== undefined &&
      `*Task completed:* ${feedback.task_completed ? "yes" : "no"}`,
    feedback.tools_used?.length && `*Tools used:* ${e(feedback.tools_used.join(", "))}`,
    ...TEXT_FIELDS.filter(([field]) => feedback[field]).map(
      ([field, heading]) => `*${heading}:*\n${e(feedback[field] ?? "")}`,
    ),
    receipt.github_issue_url && `*GitHub issue:* ${receipt.github_issue_url}`,
    receipt.github_issue_skipped_reason &&
      `*GitHub issue not filed:* ${receipt.github_issue_skipped_reason}`,
  ];
  return lines.filter(Boolean).join("\n");
}

/**
 * The tool for one server. `caller` is read per call, since the client names
 * itself in the handshake after the server is built.
 */
export function feedbackTool(
  desk: FeedbackDesk,
  caller: () => { credentialHash: string; client?: Sender["client"] },
): McpTool {
  return {
    ...FEEDBACK_TOOL,
    checkArguments: argumentChecker(FEEDBACK_TOOL_NAME, INPUT_SCHEMA, new Set()),
    execute: async (args, { client, signal }): Promise<McpToolResult> => {
      const { credentialHash, client: peer } = caller();
      const identity = await lookUpIdentity(client, signal);
      // A user's OAuth grants share one count; a key, or an unknown caller, counts alone.
      const capKey = identity.user_id ? `user:${identity.user_id}` : `credential:${credentialHash}`;
      const tally = { redactions: 0 };
      const receipt = await desk.submit(
        args as unknown as Feedback,
        { identity, capKey, client: peer },
        tally,
      );
      const resultText = JSON.stringify(receipt);
      return {
        content: [{ type: "text", text: resultText }],
        structuredContent: { ...receipt },
        report: {
          isError: false,
          resultChars: resultText.length,
          truncated: false,
          redactions: tally.redactions,
        },
      };
    },
  };
}
