import { randomUUID } from "node:crypto";

/** The most signals one request carries; a larger window goes out as numbered parts. */
export const MAX_SIGNALS_PER_REQUEST = 50;
const MAX_TITLE_CHARS = 300;
const MAX_SUMMARY_CHARS = 2000;

/** What the digest knows about a signal; only the fields below are ever sent. */
export interface WebhookSignalInput {
  signalId: string;
  title: string;
  summary: string;
  hitCount: number;
  detectorName: string;
  kind: "new" | "reopened";
}

export interface WebhookSignal {
  title: string;
  summary: string;
  hit_count: number;
  detector: { name: string };
  kind: "new" | "reopened";
  url: string;
}

export interface WebhookBody {
  type: "signals.digest" | "signals.test";
  id: string;
  sent_at: string;
  project_id: string;
  part: number;
  parts: number;
  signals: WebhookSignal[];
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max - 1).join("") + "…";
}

/**
 * The request bodies for one notification window: one body for up to 50
 * signals, more parts only past that. Each field is copied by name so nothing
 * else on the input can reach the receiver.
 */
export function buildSignalWebhookBodies(input: {
  projectId: string;
  signals: readonly WebhookSignalInput[];
  now: Date;
  signalUrl: (signalId: string) => string;
  newId?: () => string;
}): WebhookBody[] {
  const newId = input.newId ?? randomUUID;
  const parts: WebhookSignalInput[][] = [];
  for (let i = 0; i < input.signals.length; i += MAX_SIGNALS_PER_REQUEST) {
    parts.push(input.signals.slice(i, i + MAX_SIGNALS_PER_REQUEST));
  }
  const sentAt = input.now.toISOString();
  return parts.map((chunk, i) => ({
    type: "signals.digest",
    id: newId(),
    sent_at: sentAt,
    project_id: input.projectId,
    part: i + 1,
    parts: parts.length,
    signals: chunk.map((s) => ({
      title: cut(s.title, MAX_TITLE_CHARS),
      summary: cut(s.summary, MAX_SUMMARY_CHARS),
      hit_count: s.hitCount,
      detector: { name: s.detectorName },
      kind: s.kind,
      url: input.signalUrl(s.signalId),
    })),
  }));
}

/** The body of a test send: the same shape, one obviously fake signal. */
export function buildTestWebhookBody(input: {
  projectId: string;
  now: Date;
  projectSignalsUrl: string;
  newId?: () => string;
}): WebhookBody {
  return {
    type: "signals.test",
    id: (input.newId ?? randomUUID)(),
    sent_at: input.now.toISOString(),
    project_id: input.projectId,
    part: 1,
    parts: 1,
    signals: [
      {
        title: "Test signal from TraceRoot",
        summary: "This is a test request. No real signal was announced.",
        hit_count: 1,
        detector: { name: "Test detector" },
        kind: "new",
        url: input.projectSignalsUrl,
      },
    ],
  };
}
