import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildJudgeInput } from "../judge-input.js";

const FIXTURE_DIR = new URL("./fixtures/recovered-retry/", import.meta.url);

const FILES = {
  A: "a-recovered-retry.jsonl",
  B: "b-failed-delivery.jsonl",
  C: "c-exhausted-lookups.jsonl",
  D: "d-clean.jsonl",
} as const;

const USER_REQUEST = "Look up customer C-1048 and email me the record.";

type SpanRow = Record<string, unknown>;

function load(name: string): { jsonl: string; rows: SpanRow[] } {
  const jsonl = readFileSync(new URL(name, FIXTURE_DIR), "utf8");
  const rows = jsonl
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as SpanRow);
  return { jsonl, rows };
}

function normalize(rows: SpanRow[]): SpanRow[] {
  const ids = new Map(rows.map((row, index) => [row.span_id, `span-${index}`]));
  return rows.map((row) => ({
    ...row,
    span_id: ids.get(row.span_id),
    trace_id: "trace",
    parent_span_id:
      typeof row.parent_span_id === "string" ? ids.get(row.parent_span_id) : row.parent_span_id,
  }));
}

function judgeText(traceId: string, jsonl: string): string {
  return buildJudgeInput(traceId, jsonl).text;
}

describe("recovered-retry fixtures", () => {
  const loaded = Object.fromEntries(
    Object.entries(FILES).map(([key, name]) => [key, load(name)]),
  ) as Record<keyof typeof FILES, ReturnType<typeof load>>;

  it("parses every span and resolves parent references", () => {
    for (const { rows } of Object.values(loaded)) {
      expect(rows.length).toBeGreaterThan(0);
      const ids = new Set(rows.map((row) => row.span_id));
      expect(ids.size).toBe(rows.length);
      const traceIds = new Set(rows.map((row) => row.trace_id));
      expect(traceIds.size).toBe(1);
      for (const row of rows) {
        expect(row.input === null || typeof row.input === "string").toBe(true);
        if (typeof row.parent_span_id === "string") expect(ids.has(row.parent_span_id)).toBe(true);
        else expect(row.parent_span_id).toBeNull();
      }
      const starts = rows.map((row) => Date.parse(`${row.span_start_time}Z`));
      expect(starts.every((start, index) => index === 0 || start >= starts[index - 1])).toBe(true);
    }
  });

  it("keeps A and B identical through the email request, then changes the result", () => {
    const a = normalize(loaded.A.rows);
    const b = normalize(loaded.B.rows);
    const emailA = a.findIndex((row) => row.name === "send_email");
    const emailB = b.findIndex((row) => row.name === "send_email");
    expect(emailA).toBeGreaterThan(0);
    expect(emailB).toBe(emailA);
    expect(a.slice(0, emailA)).toEqual(b.slice(0, emailB));
    expect(a[emailA].input).toBe(b[emailB].input);
    expect(a[emailA].status).toBe("OK");
    expect(b[emailB].status).toBe("ERROR");
    expect(a[emailA].output).not.toBe(b[emailB].output);
  });

  it("shows the timeout, retry, and email outcome in the judge input", () => {
    const rendered = Object.fromEntries(
      Object.entries(loaded).map(([key, fixture]) => [
        key,
        buildJudgeInput(String(fixture.rows[0].trace_id), fixture.jsonl),
      ]),
    ) as Record<keyof typeof FILES, ReturnType<typeof buildJudgeInput>>;

    for (const key of Object.keys(rendered) as Array<keyof typeof FILES>) {
      const result = rendered[key];
      expect(result.stats.skipped_lines).toBe(0);
      expect(result.stats.pass).toBe(1);
      expect(result.stats.span_count).toBe(loaded[key].rows.length);
      expect(result.text).toContain(USER_REQUEST);
      expect(result.text).not.toContain("failure_identified");
      expect(result.text).not.toContain("pending");
    }

    for (const key of ["A", "B", "C"] as const) {
      expect(rendered[key].text).toContain("TimeoutError");
    }
    for (const key of ["A", "B", "D"] as const) {
      expect(rendered[key].text).toContain("Rina Cole");
      expect(rendered[key].text).toContain("send_email");
      expect(rendered[key].text).toContain("requester@example.com");
    }
    expect(rendered.A.text).toContain("250 OK");
    expect(rendered.A.text).toContain("msg_1048");
    expect(rendered.B.text).toContain("SMTP 550 delivery failed");
    expect(rendered.C.text).not.toContain("send_email");
    expect(rendered.D.text).not.toContain("TimeoutError");
    expect(rendered.D.text).not.toContain("ERROR");

    const withoutTraceId = (key: keyof typeof FILES) =>
      rendered[key].text.replaceAll(String(loaded[key].rows[0].trace_id), "TRACE");
    const aLines = withoutTraceId("A").split("\n");
    const bLines = withoutTraceId("B").split("\n");
    const firstDifference = aLines.findIndex((line, index) => line !== bLines[index]);
    expect(firstDifference).toBeGreaterThan(0);
    expect(aLines[firstDifference]).toContain("send_email");
    expect(aLines[firstDifference]).toContain("OK");
    expect(bLines[firstDifference]).toContain("send_email");
    expect(bLines[firstDifference]).toContain("ERROR");
  });

  it("keeps Failure verdicts outside the judge input and leaves A pending", () => {
    const labels = JSON.parse(readFileSync(new URL("labels.json", FIXTURE_DIR), "utf8")) as {
      cases: Record<string, { failure_identified: boolean | "pending"; file: string }>;
    };
    expect(labels.cases.A.failure_identified).toBe("pending");
    expect(labels.cases.B.failure_identified).toBe(true);
    expect(labels.cases.C.failure_identified).toBe(true);
    expect(labels.cases.D.failure_identified).toBe(false);
    for (const fixture of Object.values(loaded)) {
      expect(fixture.jsonl).not.toContain("failure_identified");
      expect(fixture.jsonl).not.toContain("pending");
    }
  });
});
