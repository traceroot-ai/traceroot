// Resend client: sending email, plus the contact and topic calls that make opt-out work.
// `sendEmail` throws on a provider error because the caller owns the retry decision. The
// contact calls never throw: they log one `[resend]` line (never the key) and return {ok:false}.
// Product mail needs a topic (opt-out) and a reply-to, and always carries the postal footer (legal).

import type { EmailHeader } from "../email-header.ts";
import { prepareEmailHeader } from "./prepare-header.ts";
import { emailRecipientsAllowed, isStagingMail } from "./recipient-policy.ts";
import { normalizeEmail, unsubscribeSecrets } from "./unsubscribe.ts";

const RESEND_API_URL = "https://api.resend.com";
const REQUEST_TIMEOUT_MS = 10_000;
/** Resend accepts only [A-Za-z0-9_-] in tag values. */
const TAG_VALUE_UNSAFE = /[^A-Za-z0-9_-]/g;

function nonBlank(value: string | undefined): string | undefined {
  return value && value.trim() ? value.trim() : undefined;
}

export type EmailKind = "transactional" | "product";

export interface ResendConfig {
  apiKey?: string;
  from?: string;
  replyTo?: string;
  productTopicId?: string;
}

export function resendConfig(
  env: NodeJS.ProcessEnv = process.env,
  kind: EmailKind = "product",
): ResendConfig {
  const apiKey = nonBlank(env.RESEND_API_KEY);
  const smtpFrom = nonBlank(env.TRACEROOT_SMTP_MAIL_FROM);
  const updatesFrom = nonBlank(env.TRACEROOT_UPDATES_EMAIL_FROM);
  if (kind === "transactional") {
    // Match password reset mail. Installations with only an updates sender can still verify.
    const from = smtpFrom && !smtpFrom.includes("<") ? `traceroot <${smtpFrom}>` : smtpFrom;
    return { apiKey, from: from ?? updatesFrom };
  }
  // Never fall back to the old shared topic, even while rolling out the staging config.
  const topic = nonBlank(env.RESEND_PRODUCT_TOPIC_ID);
  let productTopicId = topic;
  if (isStagingMail(env)) {
    productTopicId = nonBlank(env.RESEND_STAGING_PRODUCT_TOPIC_ID);
    if (productTopicId?.toLowerCase() === topic?.toLowerCase()) productTopicId = undefined;
  }
  return {
    apiKey,
    from: updatesFrom ?? smtpFrom,
    replyTo: nonBlank(env.TRACEROOT_UPDATES_EMAIL_REPLY_TO),
    productTopicId,
  };
}

/** Everything product mail needs; callers skip the whole welcome path when this is false. */
export function isProductMailConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const c = resendConfig(env);
  return Boolean(
    c.apiKey && c.from && c.replyTo && c.productTopicId && unsubscribeSecrets(env).length > 0,
  );
}

export interface ResendOptions {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

type ApiResult =
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number | null; detail: string };

/** Never throws; the error body is capped so a log line stays a line. */
async function request(
  method: "GET" | "POST" | "PATCH",
  path: string,
  body: unknown,
  opts: { apiKey: string; fetchImpl: typeof fetch; headers?: Record<string, string> },
): Promise<ApiResult> {
  let response: Response;
  try {
    response = await opts.fetchImpl(`${RESEND_API_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        "Content-Type": "application/json",
        ...opts.headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, status: null, detail: String(error).slice(0, 300) };
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    return { ok: false, status: response.status, detail };
  }
  const parsed: unknown = await response.json().catch(() => ({}));
  return { ok: true, status: response.status, body: parsed };
}

function describeFailure(result: { status: number | null; detail: string }): string {
  return `(${result.status ?? "network error"}): ${result.detail}`;
}

function warn(action: string, result: { status: number | null; detail: string }): void {
  console.warn(`[resend] ${action} failed ${describeFailure(result)}`);
}

export interface OutboundEmail {
  to: string;
  subject: string;
  text: string;
  html?: string;
  header?: EmailHeader;
  kind: EmailKind;
  replyTo?: string;
  /** Resend replays the original response for an identical request within 24 hours. */
  idempotencyKey?: string;
  tags?: Record<string, string>;
  headers?: Record<string, string>;
}

const POSTAL_ADDRESS = "989 Market St, San Francisco, CA 94103";

/**
 * Where a product email's own layout wants the postal address: put this in the
 * HTML, inside an element styled to match the email, and the address replaces
 * it. Without it, the address goes in its own paragraph at the end.
 */
export const PRODUCT_FOOTER_SLOT = "<!--traceroot:postal-address-->";

/** Product mail carries the postal address in both bodies, so the legal footer cannot be forgotten by a caller. */
function withProductFooter(email: Pick<OutboundEmail, "text" | "html">): {
  text: string;
  html?: string;
} {
  const text = `${email.text.trimEnd()}\n\ntraceroot, Inc. · ${POSTAL_ADDRESS}`;
  if (!email.html) return { text };
  if (email.html.includes(PRODUCT_FOOTER_SLOT)) {
    return {
      text,
      html: email.html.replace(PRODUCT_FOOTER_SLOT, `traceroot, Inc. · ${POSTAL_ADDRESS}`),
    };
  }
  const footer = `<p style="font-size:12px;color:#5F646B">traceroot, Inc. · ${POSTAL_ADDRESS}</p>`;
  const close = email.html.lastIndexOf("</body>");
  const html =
    close === -1
      ? `${email.html}${footer}`
      : `${email.html.slice(0, close)}${footer}${email.html.slice(close)}`;
  return { text, html };
}

export type SendSkipReason =
  | "recipient-blocked"
  | "no-api-key"
  | "no-sender"
  | "product-requires-topic"
  | "product-requires-reply-to";

export type SendResult = { sent: true; id: string } | { sent: false; reason: SendSkipReason };

/** A 200 from /emails means accepted, not delivered; the outcome is `last_event` on the email. */
export async function sendEmail(
  email: OutboundEmail,
  options: ResendOptions = {},
): Promise<SendResult> {
  if (!emailRecipientsAllowed([email.to], options.env))
    return { sent: false, reason: "recipient-blocked" };
  const config = resendConfig(options.env, email.kind);
  const replyTo = nonBlank(email.replyTo) ?? config.replyTo;
  if (!config.apiKey) return { sent: false, reason: "no-api-key" };
  if (!config.from) return { sent: false, reason: "no-sender" };
  // The topic enforces the recipient's opt-out; the sender domain is send-only, so replies need a home.
  if (email.kind === "product") {
    if (!config.productTopicId) return { sent: false, reason: "product-requires-topic" };
    if (!replyTo) return { sent: false, reason: "product-requires-reply-to" };
  }

  const headers: Record<string, string> = {};
  if (email.idempotencyKey) headers["Idempotency-Key"] = email.idempotencyKey;

  const { text, html } = email.kind === "product" ? withProductFooter(email) : email;
  const body: Record<string, unknown> = {
    from: config.from,
    to: [email.to],
    subject: email.subject,
    text,
  };
  if (html) {
    const prepared = await prepareEmailHeader({ html, header: email.header }, email.idempotencyKey);
    body.html = prepared.html;
    if (prepared.attachments) {
      body.attachments = prepared.attachments.map(({ filename, content, cid }) => ({
        filename,
        content: content.toString("base64"),
        content_id: cid,
      }));
    }
  }
  if (replyTo) body.reply_to = replyTo;
  if (email.headers && Object.keys(email.headers).length > 0) body.headers = email.headers;
  if (email.tags && Object.keys(email.tags).length > 0) {
    body.tags = Object.entries(email.tags).map(([name, value]) => ({
      name,
      value: value.replace(TAG_VALUE_UNSAFE, "_"),
    }));
  }
  if (email.kind === "product") body.topic_id = config.productTopicId;

  const result = await request("POST", "/emails", body, {
    apiKey: config.apiKey,
    fetchImpl: options.fetchImpl ?? fetch,
    headers,
  });
  if (!result.ok) throw new Error(`Resend send failed ${describeFailure(result)}`);
  const payload = result.body as { id?: string } | null;
  if (!payload?.id) throw new Error("Resend send succeeded without an email id");
  return { sent: true, id: payload.id };
}

export type TopicSubscription = "opt_in" | "opt_out";

export function splitName(name: string | null | undefined): { first?: string; last?: string } {
  const trimmed = name?.trim();
  if (!trimmed) return {};
  const space = trimmed.indexOf(" ");
  if (space === -1) return { first: trimmed };
  const first = trimmed.slice(0, space);
  const last = trimmed.slice(space + 1).trim();
  return last ? { first, last } : { first };
}

/**
 * Creates the contact when missing and leaves an existing one untouched, so one environment never
 * rewrites another's record. A read that lags a just-made create only repeats the create, which merges.
 */
export async function ensureContact(
  input: { email: string; name?: string | null },
  options: ResendOptions = {},
): Promise<{ ok: boolean }> {
  if (!emailRecipientsAllowed([input.email], options.env)) return { ok: false };
  const config = resendConfig(options.env);
  if (!config.apiKey || (isStagingMail(options.env) && !config.productTopicId))
    return { ok: false };
  const opts = { apiKey: config.apiKey, fetchImpl: options.fetchImpl ?? fetch };
  const email = normalizeEmail(input.email);

  const existing = await request("GET", `/contacts/${encodeURIComponent(email)}`, undefined, opts);
  if (existing.ok) return { ok: true };
  if (existing.status !== 404) {
    warn("contact lookup", existing);
    return { ok: false };
  }

  // New contacts inherit live topic defaults. Provision internal testers on the private topic first.
  if (isStagingMail(options.env)) return { ok: false };

  const { first, last } = splitName(input.name);
  const body: Record<string, unknown> = { email };
  if (first) body.first_name = first;
  if (last) body.last_name = last;

  const created = await request("POST", "/contacts", body, opts);
  if (!created.ok) {
    warn("contact create", created);
    return { ok: false };
  }
  return { ok: true };
}

/**
 * PATCH /contacts/{email}/topics; the body is a root-level array. A failure is
 * `rejected` when nothing was applied for certain: the provider answered with an
 * error, or nothing was sent. Without `rejected` (a network error or no answer)
 * the write may or may not have been applied.
 */
export async function setTopicSubscription(
  email: string,
  subscription: TopicSubscription,
  options: ResendOptions = {},
): Promise<{ ok: boolean; rejected?: boolean }> {
  if (!emailRecipientsAllowed([email], options.env)) return { ok: false, rejected: true };
  const config = resendConfig(options.env);
  if (!config.apiKey || !config.productTopicId) {
    console.warn(
      "[resend] topic update skipped: an API key and a separate product topic for this environment are required",
    );
    return { ok: false, rejected: true };
  }

  const result = await request(
    "PATCH",
    `/contacts/${encodeURIComponent(normalizeEmail(email))}/topics`,
    [{ id: config.productTopicId, subscription }],
    { apiKey: config.apiKey, fetchImpl: options.fetchImpl ?? fetch },
  );
  if (!result.ok) {
    warn(`topic ${subscription}`, result);
    return result.status === null ? { ok: false } : { ok: false, rejected: true };
  }
  return { ok: true };
}
