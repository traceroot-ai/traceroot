import { describe, expect, it } from "vitest";
import {
  MAX_SIGNALS_PER_REQUEST,
  buildSignalWebhookBodies,
  buildTestWebhookBody,
  type WebhookSignalInput,
} from "./payload.ts";

const sig = (n: number, over: Partial<WebhookSignalInput> = {}): WebhookSignalInput => ({
  signalId: `s${n}`,
  title: `Title ${n}`,
  summary: `Summary ${n}`,
  hitCount: n,
  detectorName: "Tool failures",
  kind: n % 2 ? "new" : "reopened",
  ...over,
});
const base = {
  projectId: "p1",
  now: new Date("2026-12-01T09:30:00Z"),
  signalUrl: (id: string) => `https://app.example/projects/p1/signals/${id}`,
  newId: () => "req-1",
};

describe("buildSignalWebhookBodies", () => {
  it("sends five signals in one request", () => {
    const bodies = buildSignalWebhookBodies({
      ...base,
      signals: [1, 2, 3, 4, 5].map((n) => sig(n)),
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].signals).toHaveLength(5);
    expect(bodies[0]).toMatchObject({
      type: "signals.digest",
      id: "req-1",
      sent_at: "2026-12-01T09:30:00.000Z",
      project_id: "p1",
      part: 1,
      parts: 1,
    });
  });

  it("carries exactly the approved fields per signal and nothing else", () => {
    const [body] = buildSignalWebhookBodies({
      ...base,
      // Extra properties on the input must not leak into the request.
      signals: [
        { ...sig(1), detectorId: "d1", email: "a@b.c", runIds: ["r1"] } as WebhookSignalInput,
      ],
    });
    expect(body.signals[0]).toEqual({
      title: "Title 1",
      summary: "Summary 1",
      hit_count: 1,
      detector: { name: "Tool failures" },
      kind: "new",
      url: "https://app.example/projects/p1/signals/s1",
    });
    expect(Object.keys(body).sort()).toEqual(
      ["id", "part", "parts", "project_id", "sent_at", "signals", "type"].sort(),
    );
  });

  it("labels a reopening", () => {
    const [body] = buildSignalWebhookBodies({ ...base, signals: [sig(2)] });
    expect(body.signals[0].kind).toBe("reopened");
  });

  it("splits more than the per-request cap into numbered parts with one send time", () => {
    let n = 0;
    const many = Array.from({ length: MAX_SIGNALS_PER_REQUEST * 2 + 1 }, (_, i) => sig(i + 1));
    const bodies = buildSignalWebhookBodies({ ...base, signals: many, newId: () => `id-${++n}` });
    expect(bodies.map((b) => [b.part, b.parts, b.signals.length])).toEqual([
      [1, 3, MAX_SIGNALS_PER_REQUEST],
      [2, 3, MAX_SIGNALS_PER_REQUEST],
      [3, 3, 1],
    ]);
    expect(new Set(bodies.map((b) => b.sent_at)).size).toBe(1);
    expect(new Set(bodies.map((b) => b.id)).size).toBe(3);
  });

  it("cuts very long titles and summaries", () => {
    const [body] = buildSignalWebhookBodies({
      ...base,
      signals: [sig(1, { title: "t".repeat(1000), summary: "s".repeat(5000) })],
    });
    expect(body.signals[0].title.length).toBeLessThanOrEqual(300);
    expect(body.signals[0].summary.length).toBeLessThanOrEqual(2000);
    expect(body.signals[0].title.endsWith("…")).toBe(true);
  });

  it("returns nothing for nothing", () => {
    expect(buildSignalWebhookBodies({ ...base, signals: [] })).toEqual([]);
  });
});

describe("buildTestWebhookBody", () => {
  it("is marked as a test and holds one clearly fake signal", () => {
    const body = buildTestWebhookBody({
      projectId: "p1",
      now: base.now,
      newId: base.newId,
      projectSignalsUrl: "https://app.example/projects/p1/signals",
    });
    expect(body.type).toBe("signals.test");
    expect(body.signals).toHaveLength(1);
    expect(body.signals[0].title).toMatch(/test/i);
    expect(body.signals[0].url).toBe("https://app.example/projects/p1/signals");
  });
});
