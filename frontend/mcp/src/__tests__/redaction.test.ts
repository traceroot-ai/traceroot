import { describe, expect, it } from "vitest";
import { REDACTED, redactCredentials } from "../redaction.js";

const redact = (value: unknown) => {
  const tally = { redactions: 0 };
  return { value: redactCredentials(value, tally) as Record<string, unknown>, ...tally };
};

describe("redactCredentials", () => {
  it("redacts credential keys at any depth and lists them next to the value", () => {
    const { value, redactions } = redact({
      trace_id: "t1",
      spans: [
        {
          span_id: "s1",
          attributes: {
            "http.request.header.authorization": "Bearer abc.def.ghi",
            api_key: "k-123",
            model: "m",
          },
        },
      ],
    });
    const attributes = (value.spans as { attributes: Record<string, unknown> }[])[0]!.attributes;
    expect(attributes).toEqual({
      "http.request.header.authorization": REDACTED,
      api_key: REDACTED,
      model: "m",
      _redactedKeys: ["http.request.header.authorization", "api_key"],
    });
    expect(value.trace_id).toBe("t1");
    expect(redactions).toBe(2);
  });

  it("keeps token counts", () => {
    const usage = {
      "llm.usage.prompt_tokens": 410,
      "llm.usage.completion_tokens": 120,
      total_tokens: 530,
    };
    const { value, redactions } = redact({ usage });
    expect(value.usage).toEqual(usage);
    expect(redactions).toBe(0);
  });

  it("redacts a whole object or list under a credential key", () => {
    const { value } = redact({ credentials: { user: "u", pass: "p" }, cookies: ["a=1"] });
    expect(value).toEqual({
      credentials: REDACTED,
      cookies: REDACTED,
      _redactedKeys: ["credentials", "cookies"],
    });
  });

  it("judges an attribute-list entry by its key", () => {
    const { value } = redact({
      attributes: [
        { key: "x-api-key", value: { stringValue: "abc" } },
        { key: "model", value: { stringValue: "m" } },
      ],
    });
    expect(value.attributes).toEqual([
      { key: "x-api-key", value: REDACTED, _redactedKeys: ["x-api-key"] },
      { key: "model", value: { stringValue: "m" } },
    ]);
  });

  it("redacts secret query parameters and passwords in URLs, keeping the rest", () => {
    const { value } = redact({
      base_url: "https://api.provider.test/v1/chat?api-version=2024&api_key=sk123&key=abc",
      next_url: "https://traceroot.test/traces?cursor=c2&limit=50",
      dsn: "postgres://app:hunter2@db.internal:5432/main",
      note: "called https://x.test/hook?token=t0k3n then retried",
    });
    expect(value.base_url).toBe(
      `https://api.provider.test/v1/chat?api-version=2024&api_key=${REDACTED}&key=${REDACTED}`,
    );
    expect(value.next_url).toBe("https://traceroot.test/traces?cursor=c2&limit=50");
    expect(value.dsn).toBe(`postgres://app:${REDACTED}@db.internal:5432/main`);
    expect(value.note).toBe(`called https://x.test/hook?token=${REDACTED} then retried`);
    expect(value._redactedKeys).toEqual(["base_url", "dsn", "note"]);
  });

  it("replaces values that are credentials on their own, wherever they sit", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----";
    const { value, redactions } = redact({
      input: "use Authorization: Bearer eyJhbGciOi.payload12.sig and sk-proj-abcdefghijklmnop1234",
      output: `key file:\n${pem}\ndone`,
      aws: `AKIA${"A".repeat(16)}`,
      plain: "nothing to see; sk-short",
    });
    expect(value.input).toBe(`use Authorization: Bearer ${REDACTED} and sk-${REDACTED}`);
    expect(value.output).toBe(
      `key file:\n-----BEGIN RSA PRIVATE KEY-----${REDACTED}-----END RSA PRIVATE KEY-----\ndone`,
    );
    expect(value.aws).toBe(`AKIA${REDACTED}`);
    expect(value.plain).toBe("nothing to see; sk-short");
    expect(redactions).toBe(4);
  });

  it("redacts inside a string that holds JSON, and re-encodes it", () => {
    const { value } = redact({
      "llm.invocation_parameters": JSON.stringify({ model: "m", password: "p", max_tokens: 10 }),
    });
    expect(JSON.parse(value["llm.invocation_parameters"] as string)).toEqual({
      model: "m",
      password: REDACTED,
      max_tokens: 10,
      _redactedKeys: ["password"],
    });
    expect(value._redactedKeys).toEqual(["llm.invocation_parameters"]);
  });

  it("keeps paging cursors, which the model passes back for the next page", () => {
    const page = { data: [], next_cursor: "cmh3xk2a90001qz8l5d2e7f4g", next_page_token: "c2tp" };
    expect(redact(page)).toEqual({ value: page, redactions: 0 });
  });

  it("returns the same value when there is nothing to redact", () => {
    const input = { a: [1, "two", { b: null }], embedded: '{"x":1}' };
    const { value, redactions } = redact(input);
    expect(value).toBe(input);
    expect(redactions).toBe(0);
  });

  it("leaves empty and null credential values alone", () => {
    const { value, redactions } = redact({ password: "", token: null });
    expect(value).toEqual({ password: "", token: null });
    expect(redactions).toBe(0);
  });
});

describe("shapes the key pass cannot see", () => {
  it("redacts run_sql cells by their column's name", () => {
    const { value, redactions } = redact({
      columns: [{ name: "trace_id" }, { name: "arrayElement(metadata, 'api_key')" }, { name: "n" }],
      rows: [
        ["t1", "plain-secret-value-456", 3],
        ["t2", "", 4],
      ],
    });
    expect(value.rows).toEqual([
      ["t1", REDACTED, 3],
      ["t2", "", 4],
    ]);
    expect(redactions).toBe(1);
  });

  it("leaves a table with no credential column untouched", () => {
    const table = { columns: [{ name: "total_tokens" }], rows: [[12]] };
    expect(redact(table).value).toBe(table);
  });

  it("redacts a credential in JSON too long to parse", () => {
    const filler = "x".repeat(210_000);
    const text = JSON.stringify({
      headers: { "x-api-key": "plain-secret-value-789" },
      body: filler,
    });
    const { value } = redact({ metadata: text });
    expect(value.metadata).not.toContain("plain-secret-value-789");
    expect(value.metadata).toContain(`"x-api-key":"${REDACTED}"`);
  });

  it.each([
    ['{"headers":{"x-api-key":"AIzaSecret123"},"body":"cut off', "AIzaSecret123"],
    ["authorization: bearer abcdefgh12345678", "abcdefgh12345678"],
    ["GOOGLE_API_KEY=AIzaSecret456 HF_TOKEN=hf_secret789", "AIzaSecret456"],
    ["GOOGLE_API_KEY=AIzaSecret456 HF_TOKEN=hf_secret789", "hf_secret789"],
    ["api_key=tr-1234-abcd", "tr-1234-abcd"],
    ["password: hunter2", "hunter2"],
  ])("redacts a named credential in free text: %s", (text, secret) => {
    expect(redact({ log: text }).value.log).not.toContain(secret);
  });

  it.each(["token_count=12", '"total_tokens": 3', '"max_tokens": 100', "monkey=banana"])(
    "keeps a count or an unrelated name in free text: %s",
    (text) => {
      expect(redact({ log: text }).value.log).toBe(text);
    },
  );

  it("replaces a value nested too deep to inspect instead of failing", () => {
    let nested: unknown = { password: "deep-secret" };
    for (let i = 0; i < 2000; i++) nested = { child: nested };
    expect(() => redact({ nested })).not.toThrow();
    expect(JSON.stringify(redact({ nested }).value)).not.toContain("deep-secret");
  });
});

describe("redaction time", () => {
  it.each([
    ["scheme characters with no ://", "ab-".repeat(70_000)],
    ["name characters with no separator", "a_".repeat(100_000)],
  ])("stays linear on a long run of %s", (_name, text) => {
    const started = performance.now();
    redact({ log: text });
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
