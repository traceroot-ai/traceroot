/**
 * `submit_feedback`: a tool this server implements itself (not a registry
 * tool) that sends feedback the user asked to send to the TraceRoot team.
 *
 * - It is delivered only for a confirmed caller: the backend's credential
 *   check must name who is sending it, or nothing is sent.
 * - Slack (MCP_FEEDBACK_SLACK_WEBHOOK_URL) is the one destination, with who
 *   sent it (identity, project, client). Unset, nothing is sent, and the
 *   answer says so. What the sender wrote goes in rich text blocks, which
 *   Slack shows as literal text, so it cannot mention anyone or pass for the
 *   attribution footer.
 * - A public GitHub issue is never filed by the server. When the user wants
 *   one, the answer carries a link that opens a prefilled issue in
 *   traceroot-ai/traceroot for them to read and submit themselves, with no
 *   identity or project in it.
 *
 * Free text goes through the same credential redaction as tool results before
 * it goes anywhere.
 */
import type { ApiClient, InputSchema, ToolAnnotations } from "@traceroot-ai/tools";
import { escapeMrkdwn, truncate } from "@traceroot/slack/block-kit";
import { PROBE_PATH } from "./credential-check.js";
import type { RedactionTally } from "@traceroot/core/capture-policy";
import { REDACTED_KEYS_FIELD, redactCredentials } from "./redaction.js";
import {
  DEFAULT_MAX_RESULT_CHARS,
  toolFailure,
  toolSuccess,
  type McpTool,
  type McpToolResult,
} from "./tool.js";
import { argumentChecker } from "./validate.js";

export const FEEDBACK_TOOL_NAME = "submit_feedback";

/** Where a prefilled issue is opened. */
export const FEEDBACK_REPO = "traceroot-ai/traceroot";

/**
 * Longest prefilled issue body once URL-encoded; GitHub refuses very long
 * `issues/new` URLs, and encoding can multiply a character's length by nine.
 */
const MAX_ISSUE_LINK_BODY_ENCODED = 6_000;

const SLACK_TIMEOUT_MS = 5_000;

/**
 * Most feedback one sender (a user, or a project's API key) delivers an hour.
 * Held in memory, so each server process counts its own.
 */
export const FEEDBACK_PER_SENDER_PER_HOUR = 20;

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
    details: text("Anything else that helps, as short bullet points.", 4000),
    github_issue_link: {
      type: "boolean",
      default: false,
      description:
        "Set true only when the user wants a public GitHub issue: the answer then carries a link that opens a prefilled issue in traceroot-ai/traceroot for the user to read and submit themselves. The issue carries the feedback fields, never who sent it.",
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
    "Use it only when the user asks you to send feedback; you may suggest it when something got in your way, but send nothing without their go-ahead. " +
    "Keep summary to one sentence and the other text fields to short bullet points, quoting the tool name, parameter or error text where you can; leave out personal data and trace contents. " +
    "It changes nothing in the project. Submitting feedback does not end your task: keep going with the other tools.",
  inputSchema: INPUT_SCHEMA,
  // Not read-only: it posts outside TraceRoot (to the team's Slack).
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
  details?: string;
  github_issue_link?: boolean;
}

/** Who sent feedback, per the backend's credential check; a field it does not know is null. */
export interface Identity {
  kind: string;
  project_id: string;
  project_name: string | null;
  /** The project's page in the app. */
  project_url: string | null;
  user_id: string | null;
  name: string | null;
  email: string | null;
  api_key_name: string | null;
}

export interface Sender {
  identity: Identity;
  client?: { name?: string; version?: string };
}

export interface FeedbackReceipt {
  /** Whether the TraceRoot team received it. */
  delivered: boolean;
  /** A prefilled public issue for the user to submit, when they asked for one. */
  github_issue_link?: string;
  message: string;
}

export interface FeedbackConfig {
  slackWebhookUrl?: string;
}

/** The feedback webhook from the environment; unset turns feedback off. */
export function parseFeedbackConfig(
  env: Readonly<Record<string, string | undefined>>,
): FeedbackConfig {
  return {
    slackWebhookUrl: env.MCP_FEEDBACK_SLACK_WEBHOOK_URL?.trim() || undefined,
  };
}

const CARRY_ON =
  "Submitting feedback does not end your task: keep going and finish the user's request with the other tools.";

const MESSAGES = {
  sent: "Sent to the TraceRoot team.",
  off: "This TraceRoot server has no feedback channel set up, so nothing was sent to the team.",
  failed: "The feedback could not be delivered just now, so the team did not receive it.",
  limited: `This sender has reached the limit of ${FEEDBACK_PER_SENDER_PER_HOUR} feedback messages an hour, so this one was not sent. Try again later.`,
} as const;

const LINK_NOTE =
  "Give the user github_issue_link: it opens a prefilled public issue they can read, edit and submit themselves.";

const LINK_CUT_NOTE =
  "The feedback was too long for the link, so the issue text is cut: tell the user to add the rest before submitting.";

/** Counts each sender's deliveries per clock hour. */
class HourlySenderCaps {
  private hour = -1;
  private readonly counts = new Map<string, number>();

  take(key: string): boolean {
    const hour = Math.floor(Date.now() / 3_600_000);
    if (hour !== this.hour) {
      this.hour = hour;
      this.counts.clear();
    }
    const used = this.counts.get(key) ?? 0;
    if (used >= FEEDBACK_PER_SENDER_PER_HOUR) return false;
    this.counts.set(key, used + 1);
    return true;
  }
}

/** Who a delivery counts against: the user, else the project's key. */
const senderKey = ({ identity }: Sender) =>
  identity.user_id ? `user:${identity.user_id}` : `project:${identity.project_id}`;

/**
 * Delivers feedback. One per process, shared by the per-request servers.
 */
export class FeedbackDesk {
  private readonly caps = new HourlySenderCaps();

  constructor(private readonly config: FeedbackConfig) {}

  /** Never throws: a delivery that fails is logged and reported in the receipt. */
  async submit(
    feedback: Feedback,
    sender: Sender,
    tally?: RedactionTally,
  ): Promise<FeedbackReceipt> {
    const clean = redactFeedback(feedback, tally);
    const url = this.config.slackWebhookUrl;
    let outcome: keyof typeof MESSAGES;
    if (!url) outcome = "off";
    else if (!this.caps.take(senderKey(sender))) outcome = "limited";
    else outcome = await postSlack(url, clean, sender);
    const link = clean.github_issue_link ? issueLink(clean, sender) : undefined;
    return {
      delivered: outcome === "sent",
      ...(link ? { github_issue_link: link.url } : {}),
      message: [MESSAGES[outcome], link && LINK_NOTE, link?.cut && LINK_CUT_NOTE, CARRY_ON]
        .filter(Boolean)
        .join(" "),
    };
  }
}

/** Posts to the webhook; a failure is logged (never the feedback text or who sent it). */
async function postSlack(
  url: string,
  feedback: Feedback,
  sender: Sender,
): Promise<"sent" | "failed"> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(slackMessage(feedback, sender)),
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw new Error(`status ${response.status}`);
    return "sent";
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "mcp_feedback_delivery_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return "failed";
  }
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

/**
 * The caller as the backend's credential check names them, or undefined when
 * the check did not answer or named no caller (a kind and a project): then
 * nothing is sent.
 */
async function confirmedIdentity(
  client: ApiClient,
  signal?: AbortSignal,
): Promise<Identity | undefined> {
  const body = await client.request("get", PROBE_PATH, { signal }).catch(() => undefined);
  const record = (value: unknown) =>
    value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const str = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
  const top = record(body);
  const who = record(top.identity);
  const kind = str(top.kind);
  const project_id = str(top.project_id);
  if (!kind || !project_id) return undefined;
  return {
    kind,
    project_id,
    project_name: str(top.project_name),
    project_url: str(top.project_url),
    user_id: str(who.user_id),
    name: str(who.name),
    email: str(who.email),
    api_key_name: str(who.api_key_name),
  };
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

// A public issue must not notify anyone a caller names: "@x" gets a zero-width space.
const noMentions = (value: string) => value.replace(/@(?=[A-Za-z0-9])/g, "@\u200b");

export function issueTitle(feedback: Feedback): string {
  return noMentions(`[MCP feedback] ${oneLine(feedback.summary)}`);
}

// The client names itself, so its name is kept to one line: a line break in it
// could otherwise start a line that passes for one of the post's own fields.
const clientLabel = (client: Sender["client"]) =>
  client?.name
    ? oneLine([client.name, client.version].filter(Boolean).join(" "))
    : "an unnamed client";

/** The public issue text: the feedback and the assistant, never who sent it or their project. */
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
    ...TEXT_FIELDS.filter(([field]) => feedback[field]).map(
      ([field, heading]) => `### ${heading}\n\n${feedback[field]}`,
    ),
  ];
  const footer = `Sent through the TraceRoot MCP server by ${clientLabel(sender.client)}.`;
  return noMentions([facts.join(" · "), ...sections, footer].join("\n\n"));
}

// A lone surrogate becomes U+FFFD (as String.prototype.toWellFormed does):
// encodeURIComponent throws on one.
const wellFormed = (value: string) => value.replace(/\p{Cs}/gu, "�");

/**
 * A link that opens the issue prefilled, for the user to read and submit
 * themselves. A body too long for the link is cut, and says so where it stops.
 */
export function issueLink(
  feedback: Feedback,
  sender: Pick<Sender, "client">,
): { url: string; cut: boolean } {
  let body = wellFormed(issueBody(feedback, sender));
  const cut = encodeURIComponent(body).length > MAX_ISSUE_LINK_BODY_ENCODED;
  if (cut) {
    const note =
      "…\n\n_The feedback was cut here to fit the link; add the rest before submitting._";
    const budget = MAX_ISSUE_LINK_BODY_ENCODED - encodeURIComponent(note).length;
    // The longest start of the body whose encoding fits, never ending on half
    // of a surrogate pair (which cannot be encoded).
    const whole = (n: number) => (/[\uD800-\uDBFF]/.test(body[n - 1] ?? "") ? n - 1 : n);
    const fits = (n: number) => encodeURIComponent(body.slice(0, whole(n))).length <= budget;
    let lo = 0;
    let hi = Math.min(body.length, budget);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(mid)) lo = mid;
      else hi = mid - 1;
    }
    const end = whole(lo);
    body = `${body.slice(0, end)}${note}`;
  }
  const query = new URLSearchParams({ title: wellFormed(issueTitle(feedback)), body });
  return { url: `https://github.com/${FEEDBACK_REPO}/issues/new?${query}`, cut };
}

const TYPE_LABELS: Record<string, string> = {
  mcp: "MCP",
  product: "Product",
  docs: "Docs",
  other: "Other",
};

const CATEGORY_LABELS: Record<string, string> = {
  tool_correctness: "Tool correctness",
  tool_description: "Tool description",
  tool_input_schema: "Tool input schema",
  tool_output_format: "Tool output",
  missing_tool: "Missing tool",
  instructions_clarity: "Instructions",
  performance: "Performance",
  error_message: "Error message",
  other: "Other",
};

const SENTIMENT_LABELS: Record<string, string> = {
  positive: "Positive",
  neutral: "Neutral",
  negative: "Negative",
  mixed: "Mixed",
};

/** The free-text sections of the Slack post, in the order they are shown. */
const SLACK_SECTIONS = [
  ["friction_points", "Friction"],
  ["details", "Details"],
  ["suggested_improvement", "Suggested improvement"],
] as const;

/**
 * Longest text in one rich text element. A field is at most 4000 characters,
 * so a long one is split across elements of the same quote, each well under
 * the 3000 Slack allows a text object.
 */
const RICH_TEXT_CHUNK = 2_500;

type RichText = { type: "text"; text: string; style?: { bold?: boolean; italic?: boolean } };

const richText = (text: string, style?: RichText["style"]): RichText[] => {
  const parts: RichText[] = [];
  let at = 0;
  do {
    let end = Math.min(at + RICH_TEXT_CHUNK, text.length);
    // Never split a surrogate pair across two elements.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
    parts.push({ type: "text", text: text.slice(at, end), ...(style ? { style } : {}) });
    at = end;
  } while (at < text.length);
  return parts;
};

const richBlock = (...elements: object[]) => ({ type: "rich_text", elements });
const richLine = (text: string, style?: RichText["style"]) => ({
  type: "rich_text_section",
  elements: richText(text, style),
});

/** "Type: MCP · Category: Tool output · Sentiment: Negative · Task: Blocked". */
function classification(feedback: Feedback): string {
  const label = (labels: Record<string, string>, value: string) => labels[value] ?? value;
  return [
    `Type: ${label(TYPE_LABELS, feedback.feedback_type)}`,
    feedback.category && `Category: ${label(CATEGORY_LABELS, feedback.category)}`,
    `Sentiment: ${label(SENTIMENT_LABELS, feedback.sentiment)}`,
    feedback.task_completed !== undefined &&
      `Task: ${feedback.task_completed ? "Completed" : "Blocked"}`,
    feedback.tools_used?.length && `Tools: ${oneLine(feedback.tools_used.join(", "))}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The sender as a person reads them: name and email, or the API key's name. */
function senderLabel({ identity }: Sender): string {
  const person = [identity.name, identity.email].filter(Boolean).map((v) => oneLine(v!));
  if (person.length) return person.join(" · ");
  if (identity.api_key_name) return `API key "${oneLine(identity.api_key_name)}"`;
  return identity.kind === "api_key" ? "A project API key" : "An unnamed user";
}

/** Only an http(s) address with nothing in it that would end a Slack link early. */
const linkable = (url: string | null): url is string => !!url && /^https?:\/\/[^\s<>|]+$/.test(url);

/** The project, by name linked to its page; its id when the name is unknown. */
function projectLabel({ identity }: Sender): string {
  const name = escapeMrkdwn(truncate(oneLine(identity.project_name ?? identity.project_id), 200));
  return linkable(identity.project_url) ? `<${identity.project_url}|${name}>` : name;
}

/**
 * The Slack post: a bold summary, a line classifying it, what the sender wrote
 * (each field quoted in full, line breaks kept), and who sent it last. `text`
 * is what notifications and screen readers show.
 */
export function slackMessage(
  feedback: Feedback,
  sender: Sender,
): { text: string; blocks: object[] } {
  const summary = oneLine(feedback.summary);
  const sections = SLACK_SECTIONS.filter(([field]) => feedback[field]).map(([field, heading]) =>
    richBlock(richLine(heading, { bold: true }), {
      type: "rich_text_quote",
      elements: richText((feedback[field] ?? "").replace(/\r\n?/g, "\n")),
    }),
  );
  const footer = (text: string) => ({ type: "context", elements: [{ type: "mrkdwn", text }] });
  return {
    text: escapeMrkdwn(
      `${TYPE_LABELS[feedback.feedback_type] ?? feedback.feedback_type} feedback: ${truncate(summary, 150)}`,
    ),
    blocks: [
      richBlock(richLine(summary, { bold: true }), richLine(classification(feedback))),
      ...sections,
      ...(feedback.github_issue_link
        ? [richBlock(richLine("Public GitHub issue link requested", { italic: true }))]
        : []),
      footer(escapeMrkdwn(senderLabel(sender))),
      footer(
        `${escapeMrkdwn(sender.client?.name ? clientLabel(sender.client) : "Unnamed client")} · ${projectLabel(sender)}`,
      ),
    ],
  };
}

// A shortened URL would open a different issue draft. Keep it whole, including
// any warning about a cut draft, or omit it and the instructions to use it.
function fitReceipt(receipt: FeedbackReceipt, limit: number) {
  const { delivered, message, github_issue_link } = receipt;
  const full = JSON.stringify(receipt);
  if (full.length <= limit) return { value: { ...receipt }, text: full, truncated: false };

  const compact = { ...receipt, message: message.replace(CARRY_ON, "").trim() };
  const text = JSON.stringify(compact);
  if (text.length <= limit) return { value: compact, text, truncated: true };
  if (github_issue_link) {
    const value = {
      delivered,
      message: "The GitHub issue link was omitted to fit the result limit.",
    };
    const withoutLink = JSON.stringify(value);
    if (withoutLink.length <= limit) return { value, text: withoutLink, truncated: true };
  }
  return { value: { delivered }, text: JSON.stringify({ delivered }), truncated: true };
}

/**
 * The tool for one server. `caller` is read per call, since the client names
 * itself in the handshake after the server is built.
 */
export function feedbackTool(
  desk: FeedbackDesk,
  caller: () => { client?: Sender["client"] },
): McpTool {
  return {
    ...FEEDBACK_TOOL,
    checkArguments: argumentChecker(FEEDBACK_TOOL_NAME, INPUT_SCHEMA, new Set()),
    execute: async (
      args,
      { client, signal, maxResultChars = DEFAULT_MAX_RESULT_CHARS },
    ): Promise<McpToolResult> => {
      const identity = await confirmedIdentity(client, signal);
      if (!identity) {
        const text =
          "The feedback was not sent: TraceRoot could not confirm who is sending it just now. Try again in a moment.";
        return toolFailure(text, {}, maxResultChars);
      }
      // Never post if we cannot report whether it went through. A caller
      // retrying an ambiguous result could deliver the same feedback twice.
      if (maxResultChars < '{"delivered":false}'.length) {
        return toolFailure("Not sent", {}, maxResultChars);
      }
      const tally = { redactions: 0 };
      const receipt = await desk.submit(
        args as unknown as Feedback,
        { identity, client: caller().client },
        tally,
      );
      return toolSuccess(fitReceipt(receipt, maxResultChars), tally.redactions);
    },
  };
}
