import { createCanvas, loadImage } from "@napi-rs/canvas";
import { fixedHeaders } from "../lib/email/fixed-headers.ts";
import * as renderer from "../lib/email/header-png.ts";
import { sendEmail as smtp } from "../lib/email/smtp.ts";
import { afterEach, expect, it, vi } from "vitest";
import { emailHeaderLines, renderEmailHeaderTable } from "../lib/email-header.ts";
import { sendEmail } from "../lib/email/resend.ts";
import { EMAIL_STOCK_LOGOS } from "../lib/email-card.ts";

const env = {
  RESEND_API_KEY: "fixture",
  TRACEROOT_UPDATES_EMAIL_FROM: "sender@example.invalid",
  TRACEROOT_UPDATES_EMAIL_REPLY_TO: "reply@example.invalid",
  RESEND_PRODUCT_TOPIC_ID: "updates",
};
const header = emailHeaderLines.welcome("generic");
const html = renderEmailHeaderTable(header, EMAIL_STOCK_LOGOS.mark);
const message = {
  subject: "Welcome",
  html,
  header,
  kind: "product",
  to: "test@example.invalid",
  text: "Welcome",
  idempotencyKey: "fixture/u1",
} as const;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("serializes exactly one private inline PNG, even on an idempotent retry", async () => {
  const bodies: string[] = [];
  const fetchImpl: typeof fetch = async (_url, options) => {
    bodies.push(String(options?.body));
    if (bodies.length === 1) throw new Error("timed out");
    return Response.json({ id: "sample" });
  };
  await expect(sendEmail(message, { env, fetchImpl })).rejects.toThrow("timed out");
  expect(bodies).toHaveLength(1);
  await sendEmail(message, { env, fetchImpl });
  expect(bodies[0]).toBe(bodies[1]);
  const body = JSON.parse(bodies[0]);
  expect(body.attachments).toHaveLength(1);
  const image = body.attachments[0];
  expect(image.content_id).not.toMatch(/test|u1|fixture/);
  expect(body.html).toContain('src="cid:' + image.content_id + '"');
  expect(body.html).toContain("HELLO");
  expect(body.html).toContain("SEND YOUR FIRST TRACE");
  expect(body.html).toContain("max-height:168px");
  expect(body.html).not.toMatch(/header:start|email_header_/);
  expect(Buffer.from(image.content, "base64").readUInt32BE(0)).toBe(0x89504e47);
  expect(body.topic_id).toBe("updates");
  expect(body.html.match(/989 Market St/g)).toHaveLength(1);
});

it.each(Object.entries(fixedHeaders))(
  "sends the bundled %s header without a runtime renderer",
  async (id, header) => {
    const draw = vi.spyOn(renderer, "renderHeaderPng").mockRejectedValue(new Error("offline"));
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ id }));
    await sendEmail(
      {
        ...message,
        header,
        html: renderEmailHeaderTable(header, EMAIL_STOCK_LOGOS.mark),
        idempotencyKey: id + "/u1",
      },
      { env, fetchImpl },
    );
    const post = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    const image = await loadImage(Buffer.from(post.attachments[0].content, "base64"));
    expect([image.width, image.height]).toEqual([1120, 336]);
    expect(post.html).toContain(header.line2);
    expect(draw).not.toHaveBeenCalled();
  },
);

it("uses stable text for unregistered keyed headers even when the renderer recovers", async () => {
  const label = emailHeaderLines.signals(3, 2);
  const mail = {
    ...message,
    header: label,
    html: renderEmailHeaderTable(label, EMAIL_STOCK_LOGOS.mark),
  };
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ id: "retry" }));
  const draw = vi.spyOn(renderer, "renderHeaderPng").mockRejectedValue(new Error("offline"));
  await sendEmail(mail, { env, fetchImpl });
  draw.mockRestore();
  await sendEmail(mail, { env, fetchImpl });
  const [first, second] = fetchImpl.mock.calls;
  expect(first[1]?.body).toEqual(second[1]?.body);
  expect(first[1]?.body).toContain("5 SIGNALS OPEN");
  expect(first[1]?.body).not.toMatch(/cid:|attachments|header:start|header:end/);
});

it("sends the unkeyed text fallback once when rendering finishes late", async () => {
  const bytes = await renderer.renderHeaderPng(header);
  let finish!: (png: Buffer) => void;
  vi.spyOn(renderer, "renderHeaderPng").mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  vi.useFakeTimers();
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ id: "fallback" }));
  const result = sendEmail({ ...message, idempotencyKey: undefined }, { env, fetchImpl });
  await vi.advanceTimersByTimeAsync(1501);
  await result;
  finish(bytes);
  await vi.advanceTimersByTimeAsync(100);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(fetchImpl.mock.calls[0][1]?.body).not.toMatch(/cid:|attachments|header:start|header:end/);
});

it.each(["font", "art", "encoding", "invalid", "oversize", "corrupt", "wrong size"])(
  "dispatches once with escaped text on %s failure",
  async (reason) => {
    const draw = vi.spyOn(renderer, "renderHeaderPng");
    if (reason === "invalid") draw.mockResolvedValueOnce(Buffer.from("no image"));
    else if (reason === "oversize") draw.mockResolvedValueOnce(Buffer.alloc(512 * 1024 + 1));
    else if (reason === "wrong size")
      draw.mockResolvedValueOnce(createCanvas(1, 1).toBuffer("image/png"));
    else if (reason === "corrupt") {
      const source = await renderer.renderHeaderPng(header);
      draw.mockResolvedValueOnce(Buffer.concat([source.subarray(0, 33), source.subarray(-12)]));
    } else draw.mockRejectedValueOnce(new Error(reason + " private name"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mock = vi.fn<typeof fetch>(async () => Response.json({ id: "fallback" }));
    const label = { line1: "R&D <event>", line2: "FIRST LOOK" };
    const html = renderEmailHeaderTable(label, EMAIL_STOCK_LOGOS.mark);
    await sendEmail(
      { ...message, html, header: label, idempotencyKey: undefined },
      { env, fetchImpl: mock },
    );
    expect(mock).toHaveBeenCalledTimes(1);
    const post = JSON.parse(String(mock.mock.calls[0][1]?.body));
    expect(post.attachments).toBeUndefined();
    expect(post.html).toContain("R&amp;D &lt;event&gt;");
    expect(post.html).not.toMatch(/cid:|header:start|header:end/);
    expect(post.text).toContain(message.text);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private name");
  },
);

it("skips painting disabled senders, empty lists and custom logos", async () => {
  const draw = vi.spyOn(renderer, "renderHeaderPng");
  vi.stubEnv("TRACEROOT_SMTP_URL", "");
  expect(await smtp({ ...message, to: [message.to] })).toBe(false);
  vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://fixture.invalid");
  expect(await smtp({ ...message, to: [] })).toBe(false);
  expect(await sendEmail(message, { env: {} })).toEqual({ sent: false, reason: "no-api-key" });
  const html = renderEmailHeaderTable(header, { url: "https://example.invalid/logo.png" });
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ id: "custom" }));
  await sendEmail({ ...message, html }, { env, fetchImpl });
  const sent = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
  expect(sent.attachments).toBeUndefined();
  expect(sent.html).toContain("https://example.invalid/logo.png");
  expect(sent.html).not.toMatch(/cid:|header:start|header:end/);
  expect(draw).not.toHaveBeenCalled();
});
