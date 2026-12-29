import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { mock } from "node:test";
import { loadImage } from "@napi-rs/canvas";
import nodemailer, { type SendMailOptions } from "nodemailer";
import PostalMime from "postal-mime";
import type { PendingSignal } from "../../worker/src/ee/signals/digest.ts";
import { checkCoverage } from "./coverage.mts";

// No outbound network, including when a new sender forgets the injection point.
const mailer: typeof nodemailer = createRequire(import.meta.url)("nodemailer");
mock.method(net.Socket.prototype, "connect", () => {
  throw new Error("network disabled");
});
mock.method(globalThis, "fetch", () => {
  throw new Error("unexpected fetch");
});

const app = "https://app.example.invalid";
const to = "preview@example.invalid";
const from = "sender@example.invalid";
const user = { id: "sample", email: to, name: "Sam" };
Object.assign(process.env, {
  BETTER_AUTH_URL: app,
  NEXT_PUBLIC_APP_URL: app,
  TRACEROOT_CLOUD_ENV: "staging",
  BETTER_AUTH_SECRET: "fixture",
  INTERNAL_API_SECRET: "fixture",
  TRACEROOT_SMTP_URL: "smtp://192.0.2.1:2525",
  TRACEROOT_SMTP_MAIL_FROM: from,
  NEXT_PUBLIC_LOGO_URL: "",
  RESEND_API_KEY: "fixture",
  OPENAI_API_KEY: "fixture",
  TRACEROOT_UPDATES_EMAIL_REPLY_TO: from,
  TRACEROOT_UPDATES_EMAIL_FROM: from,
  TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET: "fixture",
  RESEND_PRODUCT_TOPIC_ID: "product",
  LIFECYCLE_EMAILS_ENABLED: "true",
  LIFECYCLE_EMAILS_DRY_RUN: "false",
  WELCOME_SLACK_INVITE_LINE_ENABLED: "false",
  NEXT_PUBLIC_DOCS_URL: app + "/docs",
  NEXT_PUBLIC_GITHUB_REPO_URL: app + "/github",
  NEXT_PUBLIC_FOUNDERS_CAL_URL: app + "/book",
  DEMO_WORKSPACE_ID: "demo",
});
// Seed the data read by the UI and worker before they import the Prisma singleton.
// Assertions stop at outgoing requests, without a database or queue.
let openSignals = 0;
let pending: PendingSignal[] = [];
let signalProject = "Checkout";
const loop = { id: "first", name: "First look", createdBy: "system:first-look" };
const active = {
  status: "ACTIVE",
  emailRecipient: to,
  pageEmailRecipient: to,
  project: { name: "Checkout", workspace: { name: "Acme" }, deleteTime: null },
};
Object.assign(globalThis, {
  prisma: {
    alert: { findUnique: async () => active, updateMany: async () => ({ count: 1 }) },
    user: { findUnique: async () => user },
    $queryRaw: async () => pending,
    $transaction: async () => {}, // recordDigest follows delivery
    detector: {
      findMany: async () => [
        { id: "lookup", name: "Lookup", enableSignals: true },
        { id: "search", name: "loop:first", owner: "loop", loop, enableSignals: true },
      ],
    },
    emailSend: { create: async () => ({ id: "fixture" }), updateMany: async () => ({ count: 1 }) },
    project: {
      findFirst: async ({ where }: { where: { workspaceId?: string } }) => ({
        id: where.workspaceId === "demo" ? "demo" : "p1",
        name: signalProject,
        alertConfig: { emailAddresses: [to] },
        workspace: { id: "w1" },
      }),
      findMany: async () => (openSignals ? [{ id: "p1" }] : []),
    },
    signal: { groupBy: async () => [{ projectId: "p1", _count: { _all: openSignals } }] },
    workspace: {
      findFirst: async () => ({
        id: "w1",
        slackIntegration: null,
        _count: { githubInstallations: 0 },
      }),
    },
  },
});
const transport = mailer.createTransport({
  streamTransport: true,
  buffer: true,
  newline: "windows",
});
const outgoing: { message: Buffer; attachment?: Buffer }[] = [];
// The worker uses ESM and the UI uses the CommonJS facade. Intercept both
// transport factories, leaving actual MIME assembly to Nodemailer.
for (const instance of new Set([mailer, nodemailer]))
  mock.method(instance, "createTransport", () => ({
    async sendMail(mail: SendMailOptions) {
      const { message, envelope } = await transport.sendMail(mail);
      assert.deepEqual(envelope, { from, to: [to] });
      assert(Buffer.isBuffer(message));
      const attachment = mail.attachments?.[0]?.content;
      assert(attachment === undefined || Buffer.isBuffer(attachment));
      outgoing.push({ message, attachment });
      return { accepted: [to], rejected: [] };
    },
  }));
const { verifyUnsubscribeToken } = await import("@traceroot/core/email");
const { env } = await import("../../ui/src/env.ts");
const { sendWelcomeEmail } = await import("../../ui/src/lib/email/welcome/send-welcome-email.ts");
const { sendFollowUp } = await import("../../ui/src/lib/lifecycle/follow-up-job.ts");
const { sendPasswordResetEmail } =
  await import("../../ui/src/lib/email/send-password-reset-email.ts");
const { sendInviteEmail } = await import("../../ui/src/lib/email/send-invite-email.ts");
const { sendUsageQuotaEmail, sendDigestAlertEmail } =
  await import("../../worker/src/notifications/email.ts");
const { flushSignalDigest } = await import("../../worker/src/ee/signals/digest.ts");
const { postDeletedAlertClose } = await import("../../ui/src/lib/alerts/post-deleted-close.ts");
const { sendAlertNotification, sendAlertClose } =
  await import("../../worker/src/notifications/alert-slack.ts");

const outDir = process.argv[2];
assert(outDir, "Pass a directory for the serialized messages and visual fixtures");
const baseline = process.argv.includes("--baseline");
const raw = path.join(outDir, "raw");
fs.mkdirSync(raw, { recursive: true });
type Mode = "stock" | "custom" | "fallback";
const manifest: {
  id: string;
  subject: string;
  fact: string;
  transport: "smtp" | "resend";
  mode: Mode;
  headerHash?: string;
}[] = [];
const posts: { payload: string; idempotencyKey: string | null }[] = [];
const fetchImpl: typeof fetch = async (endpoint, init) => {
  assert.equal(endpoint, "https://api.resend.com/emails");
  assert.equal(init?.method, "POST");
  assert(typeof init.body === "string");
  posts.push({
    payload: init.body,
    idempotencyKey: new Headers(init.headers).get("idempotency-key"),
  });
  return Response.json({ id: "test" });
};

function checkLinks(html: string, text: string, target: string) {
  const links = [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/gi)].map(
    (m) => new URL(m[1].replaceAll("&amp;", "&")).href,
  );
  assert(links.includes(new URL(target).href), "missing destination " + target);
  for (const link of links)
    assert(
      [app, "https://traceroot.ai"].includes(new URL(link).origin),
      "unexpected destination " + link,
    );
  for (const link of text.match(/https:\/\/[^\s)]+/g) ?? [])
    assert(
      links.includes(new URL(link.replace(/\.$/, "")).href),
      "plain-text URL missing in HTML " + link,
    );
}

async function checkHeader(html: string, cid: string, png: Buffer) {
  assert.deepEqual(
    [...html.matchAll(/src="cid:([^"]+)"/g)].map((m) => m[1]),
    [cid],
    "inline CID mismatch",
  );
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "invalid header PNG");
  assert.doesNotMatch(html, /email_header_|header:start|header:end/);
  assert.doesNotMatch(cid, /sample|preview|example\.invalid/);
  const { width, height } = await loadImage(png);
  assert.equal(width, 1120);
  assert.equal(height, 336);
}

async function capture(
  id: string,
  send: () => Promise<unknown>,
  fact: string,
  target: string,
  mode: Mode = "stock",
) {
  const result = await send();
  assert.equal(posts.length + outgoing.length, 1, id + " must dispatch exactly once");
  const post = posts.pop();
  const smtp = outgoing.pop();
  const stream = smtp?.message;
  const transport = post ? "resend" : "smtp";
  let subject: string, text: string, html: string;
  const expectImage = !baseline && mode === "stock";
  let cid: string | undefined, png: Buffer | undefined;
  if (post) {
    fs.writeFileSync(path.join(raw, id + ".json"), post.payload);
    const body = JSON.parse(post.payload);
    assert.deepEqual(body.to, [to]);
    if (id === "verify-email") {
      assert.equal(body.from, `traceroot <${from}>`);
      assert.equal(body.reply_to, undefined);
      assert.equal(body.topic_id, undefined);
      assert.equal(body.headers?.["List-Unsubscribe"], undefined);
      assert.equal(body.headers?.["List-Unsubscribe-Post"], undefined);
      assert.deepEqual(body.tags, [
        { name: "category", value: "transactional" },
        { name: "template", value: id },
      ]);
    } else {
      assert.equal(body.from, from);
      assert.equal(body.reply_to, from);
      assert.deepEqual(result, { status: "sent", id: "test" });
      const campaign = id.startsWith("welcome-")
        ? "welcome"
        : openSignals
          ? "connect_slack_github"
          : id.startsWith("first_loop-")
            ? "first_loop"
            : id;
      assert.equal(post.idempotencyKey, campaign + "/" + user.id);
      assert.equal(body.topic_id, "product");
      assert.deepEqual(body.tags, [
        { name: "category", value: "product" },
        { name: "template", value: campaign },
        ...(openSignals ? [{ name: "variant", value: "open_signals" }] : []),
      ]);
      assert.equal(body.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
      const optOut = body.headers["List-Unsubscribe"].match(/<(https:\/\/[^>]+)>/)[1];
      const url = new URL(optOut);
      assert.equal(url.origin + url.pathname, app + "/api/email/unsubscribe");
      assert.deepEqual(verifyUnsubscribeToken(url.searchParams.get("t") ?? ""), {
        valid: true,
        email: to,
      });
      assert(body.text.includes(optOut) && body.html.includes('href="' + optOut + '"'));
      for (const part of [body.text, body.html])
        assert.equal(part.split("989 Market St, San Francisco, CA 94103").length, 2);
    }
    ({ subject, text, html } = body);
    assert.equal(body.attachments?.length ?? 0, expectImage ? 1 : 0, id);
    if (expectImage) {
      const part = body.attachments[0];
      assert.match(part.filename, /\.png$/);
      cid = part.content_id;
      png = Buffer.from(part.content, "base64");
      assert(png.toString("base64") === part.content);
    }
  } else {
    assert(stream);
    assert.notEqual(result, false, id);
    assert(
      stream.includes("Content-Type: text/plain") && stream.includes("Content-Type: text/html"),
    );
    fs.writeFileSync(path.join(raw, id + ".eml"), stream);
    const message = await PostalMime.parse(stream);
    assert.deepEqual(
      message.to?.map((recipient) => recipient.address),
      [to],
    );
    assert.equal(message.from?.address, from);
    assert(message.subject && message.html && message.text);
    subject = message.subject;
    text = message.text;
    html = message.html;
    assert.equal(message.attachments.length, expectImage ? 1 : 0, id);
    if (expectImage) {
      assert(stream.includes("multipart/related"));
      const part = message.attachments[0];
      assert.equal(part.mimeType, "image/png");
      assert.equal(part.disposition, "inline");
      assert.match(part.filename ?? "", /\.png$/);
      cid = part.contentId?.replace(/^<|>$/g, "");
      assert(part.content instanceof ArrayBuffer);
      png = Buffer.from(part.content);
      assert.deepEqual(png, smtp.attachment, id + " MIME changed the PNG");
    }
  }
  assert(subject && text && html);
  assert(text.includes(fact), id + " missing plain text: " + fact);
  if (!baseline) {
    assert.doesNotMatch(html, /header:start|header:end/);
    assert.doesNotMatch(html, /<meta[^>]+(?:supported-)?color-schemes?[^>]+light only/i);
  }
  checkLinks(html, text, target);
  assert.doesNotMatch(html, /<!--traceroot:|\bundefined\b/);
  if (expectImage) {
    assert(cid && png, id + " missing header");
    await checkHeader(html, cid, png);
    if (id === "reset") {
      // Deliberately damage the actual decoded reset fixture to test the guards.
      await assert.rejects(checkHeader(html, "orphan", png), /inline CID mismatch/);
      await assert.rejects(checkHeader(html, cid, png.subarray(8)), /invalid header PNG/);
      assert.throws(
        () => checkLinks(html.replace(target, app + "/wrong"), text, target),
        /missing destination/,
      );
    }
    html = html.replace("cid:" + cid, "data:image/png;base64," + png.toString("base64"));
  }
  assert(!html.includes("cid:"), id + " orphan CID");
  if (mode === "custom") assert(html.includes(process.env.NEXT_PUBLIC_LOGO_URL!));
  if (mode !== "stock") assert(html.includes("YOU ARE INVITED"));
  html = html.replace(
    /src="https:\/\/raw\.githubusercontent\.com\/traceroot-ai\/traceroot\/[^/]+\/frontend\/ui\/public\/images\/([\w.-]+\.png)"/g,
    (_, filename) =>
      'src="data:image/png;base64,' +
      fs.readFileSync(path.join("ui/public/images", filename)).toString("base64") +
      '"',
  );
  assert.doesNotMatch(html, /<img[^>]+src="(?!data:image\/png;)/i);
  fs.writeFileSync(path.join(outDir, id + ".html"), html);
  assert(!manifest.some((sample) => sample.id === id), "duplicate fixture " + id);
  manifest.push({
    id,
    subject,
    fact,
    transport,
    mode,
    headerHash: png && createHash("sha256").update(png).digest("hex"),
  });
}

if (!baseline) {
  const { buildFirstLookEmail } = await import("../../worker/src/loops/first-look-email-render.ts");
  const { buildFirstLookReport } = await import("@traceroot/core/loops/pure");
  const { sendEmail } = await import("@traceroot/core/smtp");
  const { signUnsubscribeToken, UNSUBSCRIBE_PATH } = await import("@traceroot/core/email");
  const unsubscribeUrl = `${app}${UNSUBSCRIBE_PATH}?t=${signUnsubscribeToken(to)}`;
  for (const variant of ["findings", "healthy", "neutral"] as const) {
    const summary = {
      findings: [
        "5 of 55 traces may contain duplicate model calls.",
        "1. [Setup] Two spans record the same request ID. Check instrumentation before using the totals to estimate cost.",
        "Fix prompt: Private change instructions.",
        "2. [Speed] A repeated search added 2.4 seconds to each of six tasks.",
      ].join("\n"),
      healthy:
        "Your app looks healthy. We found nothing worth fixing.\nLooks healthy: setup, cost, speed, noise and bugs.",
      neutral: "There were too few traces to assess retry behavior.",
    }[variant];
    const report = buildFirstLookReport(summary);
    const email = buildFirstLookEmail(
      {
        projectId: "p1",
        projectName: "Coding assistant",
        loopId: loop.id,
        runId: "run1",
        status: variant === "findings" ? "succeeded" : "quiet",
        findingCount: variant === "findings" ? 2 : 0,
        agentStatus: variant === "neutral" ? "budget_exhausted" : "submitted",
        summary: report.summary,
        tracesRead: 11,
        metadata: { reportV1: report.reportV1, toolCalls: 16 },
      },
      { firstName: user.name, unsubscribeUrl },
    );
    assert.equal(email.variant, variant);
    for (const part of [email.text, email.html]) {
      assert.doesNotMatch(part, /Private change instructions|Fix prompt/i);
      assert(part.includes(unsubscribeUrl));
      assert.equal(part.split("989 Market St, San Francisco, CA 94103").length, 2);
    }
    await capture(
      "first-look-" + variant,
      () => sendEmail({ ...email, to: [to] }),
      variant === "findings"
        ? "5 of 55 traces"
        : variant === "healthy"
          ? "found nothing worth fixing"
          : "See what it found",
      app + "/projects/p1/loops/first?report=run1",
    );
  }
}

for (const variant of ["generic", "exploring", "self-hosted"] as const) {
  env.TRACEROOT_CLOUD_ENV = variant === "self-hosted" ? undefined : "staging";
  await capture(
    "welcome-" + variant,
    () =>
      sendWelcomeEmail(
        {
          userId: user.id,
          email: to,
          name: user.name,
          variant: variant === "self-hosted" ? undefined : variant,
        },
        { fetchImpl },
      ),
    "Welcome to traceroot",
    variant === "exploring" ? app + "/projects/demo/traces" : app,
  );
}
env.TRACEROOT_CLOUD_ENV = "staging";
const followUps = {
  setup_help: ["Open setup", app + "/projects/p1/traces"],
  last_note: ["Open the demo project", app + "/projects/demo/traces"],
  connect_slack_github: ["Open integrations", app + "/workspaces/w1/settings/integrations"],
  first_eval: ["Run your first eval", "https://traceroot.ai/docs/evals/get-started"],
} as const;
for (const campaign of Object.keys(followUps) as (keyof typeof followUps)[]) {
  const [label, url] = followUps[campaign];
  await capture(campaign, () => sendFollowUp(user, campaign, { fetchImpl }), label, url);
}
if (!baseline) {
  const url = app + "/projects/p1/loops/new?from=next-steps";
  await capture(
    "first_loop",
    () => sendFollowUp(user, "first_loop", { fetchImpl, loop: { kind: "new", url } }),
    "Set up your first loop",
    url,
  );
}
if (!baseline) {
  const { sendVerificationEmail } = await import("../../ui/src/lib/signup/verification-email.ts");
  const url = app + "/api/auth/verify-email?token=sample&callbackURL=%2Fonboarding";
  await capture(
    "verify-email",
    () => sendVerificationEmail({ user, url }, { fetchImpl }),
    "expires in 24 hours",
    url,
  );
}
const resetUrl = app + "/reset/demo";
await capture(
  "reset",
  () => sendPasswordResetEmail({ to, resetUrl }),
  "expires in 1 hour",
  resetUrl,
);
const invite = (workspaceName: string, role = "MEMBER") =>
  sendInviteEmail({
    to,
    inviterName: "Alex",
    inviterEmail: "alex@example.invalid",
    workspaceName,
    inviteId: "demo",
    role,
  });
await capture("invite", () => invite("数据平台团队"), "数据平台团队", app + "/invites/demo");
const project = { projectId: "p1", projectName: "Checkout" };
const windowStart = new Date("2026-12-16T04:00:00Z"),
  windowEnd = new Date("2026-12-16T04:30:00Z");
await capture(
  "detector",
  () =>
    sendDigestAlertEmail({
      ...project,
      to: [to],
      windowStart,
      windowEnd,
      total: 5,
      entries: [
        { detectorId: "1", detectorName: "Tool error", findingCount: 3, latestTraceId: "abc123" },
        {
          detectorId: "2",
          detectorName: "Response quality",
          findingCount: 2,
          latestTraceId: "def456",
        },
      ],
    }),
  "2 detectors",
  app + "/projects/p1/detectors",
);
function signalRow(i: number, reopened: boolean): PendingSignal {
  return {
    id: "s" + i,
    detectorId: "lookup",
    title: "Checkout failure " + (i + 1),
    status: "open",
    criteriaCovers: "Order lookup failed.",
    hitCount: 2,
    notifiedHitCount: 0,
    reopenSeq: reopened ? 1 : 0,
    notifiedReopenSeq: reopened ? 0 : null,
    runIds: ["r" + i],
    groupKey: null,
    firstSeenAt: new Date(0),
    lastSeenAt: new Date(0),
    mergedIntoId: null,
  };
}
const flush = () => flushSignalDigest(project.projectId, windowEnd.getTime());
pending = Array.from({ length: 5 }, (_, i) => signalRow(i, i >= 3));
await capture("signals", flush, "3 new, 2 reopened", app + "/projects/p1/signals");
for (const kind of ["warning", "blocked"] as const)
  for (const meter of ["events", "rca", "detector"] as const) {
    await capture(
      kind + "-" + meter,
      () =>
        sendUsageQuotaEmail({
          to: [to],
          kind,
          meter,
          workspaceId: "w1",
          workspaceName: "Checkout",
          used: kind === "warning" ? 49999 : 50000,
          cap: 50000,
        }),
      kind === "warning" ? "99%" : "paused",
      app + "/workspaces/w1/settings/billing",
    );
  }
const alert = { projectId: "p1", alertId: "a1", name: "Checkout latency", targets: { email: to } };
const listUrl = app + "/projects/p1/alerts";
const url = listUrl + "/a1";
for (const severity of ["ALERT", "OK", "NO_DATA"] as const) {
  await capture(
    "metric-" + severity,
    () =>
      sendAlertNotification({
        ...alert,
        windowStart: +windowStart,
        windowEnd: +windowEnd,
        previousSeverity: "ALERT",
        severity,
        threshold: 2000,
        value: severity === "ALERT" ? 2950 : severity === "OK" ? 1800 : null,
        thresholdOperator: ">",
        measure: "latency",
        aggregation: "p95",
        window: "30m",
      }),
    "30m",
    url,
  );
}
await capture(
  "metric-closed-deleted",
  () => postDeletedAlertClose({ ...alert, actorName: user.name }),
  "Rule deleted",
  listUrl,
);
for (const reason of ["edited", "resumed"] as const)
  await capture(
    "metric-closed-" + reason,
    () =>
      sendAlertClose({
        ...alert,
        kind: "close",
        actorUserId: user.id,
        at: windowEnd.toISOString(),
        reason,
      }),
    "Rule " + reason,
    url,
  );
if (!baseline) {
  checkCoverage(manifest);
  // A stale destination must not get a close.
  await sendAlertClose({
    ...alert,
    kind: "close",
    actorUserId: user.id,
    at: windowEnd.toISOString(),
    reason: "edited",
    targets: { email: "old@example.invalid" },
  });
  await postDeletedAlertClose({ ...alert, actorName: null, targets: {} });
  assert.equal(outgoing.length + posts.length, 0);
  await assert.rejects(
    capture(
      "duplicate",
      async () => {
        await sendPasswordResetEmail({ to, resetUrl });
        await sendPasswordResetEmail({ to, resetUrl });
      },
      "",
      resetUrl,
    ),
    /must dispatch exactly once/,
  );
  outgoing.length = 0;
}
if (process.argv.includes("--variants")) {
  if (!baseline) {
    const loops = app + "/projects/p1/loops";
    for (const [kind, url, label] of [
      ["single", loops + "/l1", "Open your loop"],
      ["list", loops, "Choose a loop"],
    ] as const) {
      await capture(
        `first_loop-${kind}`,
        () => sendFollowUp(user, "first_loop", { fetchImpl, loop: { kind, url } }),
        label,
        url,
      );
    }
  }
  pending = [
    {
      ...signalRow(1, false),
      title: "Repeated search tool failures",
      criteriaCovers:
        "The agent repeatedly fails to retrieve search results and retries the same request without changing its parameters.",
      detectorId: "search",
      hitCount: 8,
    },
  ];
  signalProject = "my-llm-project";
  await capture(
    "first-look",
    flush,
    "Found by loop First look · 8 hits",
    app + "/projects/p1/signals?signalId=s1",
  );
  signalProject = "Checkout";
  pending = Array.from({ length: 46 }, (_, i) => ({
    ...signalRow(i, true),
    detectorId: "search",
    title: "Repeated search tool failures",
    hitCount: 8,
    criteriaCovers: "",
  }));
  await capture(
    "signals-overflow",
    flush,
    "+1 more signal",
    app + "/projects/p1/signals?signalId=s44",
  );
  await capture(
    "detector-overflow",
    () =>
      sendDigestAlertEmail({
        ...project,
        to: [to],
        windowStart,
        windowEnd: new Date(+windowStart + 3600000),
        total: 46,
        summary: "Repeated failures on long tool names",
        entries: Array.from({ length: 46 }, (_, i) => ({
          detectorId: "d" + i,
          detectorName: "long_tool_name_" + i,
          findingCount: 1,
          latestTraceId: "",
        })),
      }),
    "+1 more detector",
    app + "/projects/p1/detectors",
  );
  await capture(
    "invite-long",
    () => invite("长名称测试" + "w".repeat(80), "ADMIN"),
    "长名称测试",
    app + "/invites/demo",
  );
  await capture(
    "invite-fallback",
    () => invite("QA 🚀"),
    "QA 🚀",
    app + "/invites/demo",
    "fallback",
  );
  process.env.NEXT_PUBLIC_LOGO_URL =
    "https://raw.githubusercontent.com/traceroot-ai/traceroot/main/frontend/ui/public/images/traceroot_icon_email.png";
  await capture(
    "invite-custom",
    () => invite("Design", "VIEWER"),
    "Design",
    app + "/invites/demo",
    "custom",
  );
  process.env.NEXT_PUBLIC_LOGO_URL = "";
  for (openSignals of [1, 2]) {
    await capture(
      "follow-up-signals-" + openSignals,
      () => sendFollowUp(user, "connect_slack_github", { fetchImpl }),
      openSignals + " open signal",
      app + "/projects/p1/signals?from=email-open-signals",
    );
  }
}
fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(manifest.length, "product emails captured locally (mocked delivery)");
