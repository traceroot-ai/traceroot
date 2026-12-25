import { describe, expect, it } from "vitest";
import {
  CREDENTIAL_KEY,
  REDACTED,
  applyCapturePolicy,
  boundedText,
  redactSecrets,
  redactValue,
} from "../lib/capture-policy.ts";

// A truncated result may carry one uncharged "[withheld: budget]" (or "…")
// placeholder capArgs doesn't bill to the budget, plus the string-escaping
// bytes the byte accounting approximates rather than counts exactly (see the
// capArgs doc comment). This bounds that gap in the tests below.
const BUDGET_SLACK_BYTES = 64;

describe("redactSecrets", () => {
  it.each([
    ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_[REDACTED]"],
    ["gho_abcdefghijklmnopqrstuvwxyz0123456789", "gho_[REDACTED]"],
    ["sk-proj-abcdefghijklmnopqrstuvwxyz0123456789", "sk-[REDACTED]"],
    ["AKIAIOSFODNN7EXAMPLE", "AKIA[REDACTED]"],
    ["Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def", "Authorization: Bearer [REDACTED]"],
    ["OPENAI_API_KEY=abc123def456", "OPENAI_API_KEY=[REDACTED]"],
  ])("redacts %s", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });
  it("leaves ordinary text alone", () => {
    expect(redactSecrets("git log --oneline -10")).toBe("git log --oneline -10");
  });

  it("redacts credentials regardless of case or naming shape", () => {
    // An earlier pattern required a 3+ uppercase prefix and a capital "Bearer",
    // which let the most common shapes through: bare TOKEN=/PASSWORD= and
    // lowercase api_key= in a .env file or a printed environment, and a
    // lowercase bearer scheme in an echoed header.
    const cases: Array<[string, string]> = [
      ["bearer abcdefgh12345678", "bearer [REDACTED]"],
      ["authorization: BEARER abcdefgh12345678", "authorization: BEARER [REDACTED]"],
      ["TOKEN=supersecretvalue", "TOKEN=[REDACTED]"],
      ["PASSWORD=hunter2xx", "PASSWORD=[REDACTED]"],
      ["api_key=abc123def456", "api_key=[REDACTED]"],
      ["DB_PASSWORD=pw12345", "DB_PASSWORD=[REDACTED]"],
    ];
    for (const [input, expected] of cases) expect(redactSecrets(input)).toBe(expected);
  });

  it("leaves ordinary assignments alone", () => {
    expect(redactSecrets("count=42")).toBe("count=42");
    expect(redactSecrets("monkey=business")).toBe("monkey=business");
    expect(redactSecrets("token_count: 12")).toBe("token_count: 12");
    expect(redactSecrets("https://example.com:8080/path")).toBe("https://example.com:8080/path");
  });

  it("redacts quoted assignment values", () => {
    // .env files and shell exports quote their values; the value class used to
    // stop at the opening quote and let the whole thing through.
    const cases: Array<[string, string]> = [
      ['PASSWORD="hunter2xx"', "PASSWORD=[REDACTED]"],
      ["export DB_PASSWORD='hunter2xx'", "export DB_PASSWORD=[REDACTED]"],
      ['API_KEY = "abc123def456"', "API_KEY=[REDACTED]"],
      ['PASSWORD=""', "PASSWORD=[REDACTED]"],
    ];
    for (const [input, expected] of cases) expect(redactSecrets(input)).toBe(expected);
  });

  it("redacts the colon form: JSON, YAML and header names", () => {
    const cases: Array<[string, string]> = [
      [
        '{"password":"hunter2xx","api_key":"abc123def456","n":1}',
        '{"password":[REDACTED],"api_key":[REDACTED],"n":1}',
      ],
      ['API_KEY: "abc123def456"', "API_KEY: [REDACTED]"],
      ["db_password: hunter2xx\nhost: db", "db_password: [REDACTED]\nhost: db"],
      ["x-api-key: abc123def456", "x-api-key: [REDACTED]"],
      [
        '{"http.request.header.authorization":"Bearer abc.def.ghi"}',
        '{"http.request.header.authorization":"Bearer [REDACTED]"}',
      ],
    ];
    for (const [input, expected] of cases) expect(redactSecrets(input)).toBe(expected);
  });

  it("redacts Stripe keys in both live and test shapes", () => {
    // Assembled at runtime so the fixture never appears as a key-shaped
    // literal to secret scanners; the redactor only sees the joined string.
    const liveKey = ["sk", "live", "abcdefghijklmnop"].join("_");
    const testKey = ["sk", "test", "abcdefghijklmnop"].join("_");
    expect(redactSecrets(liveKey)).toBe("sk_live_[REDACTED]");
    expect(redactSecrets(testKey)).toBe("sk_test_[REDACTED]");
    expect(redactSecrets(`STRIPE_KEY: ${liveKey}`)).toBe("STRIPE_KEY: [REDACTED]");
  });

  it("redacts the password segment of a connection URL", () => {
    // The pattern is scheme-agnostic; a made-up scheme keeps this fixture from
    // tripping secret scanners that recognise real database URL shapes.
    expect(redactSecrets("svc://app:hunter2xx@db.internal:5432/app")).toBe(
      "svc://app:[REDACTED]@db.internal:5432/app",
    );
  });

  it("redacts a connection-URL password holding `@` up to its last `@`", () => {
    expect(redactSecrets("svc://app:hun@ter2@db.internal/app")).toBe(
      "svc://app:[REDACTED]@db.internal/app",
    );
  });

  it("does not run a connection-URL match across JSON fields", () => {
    // A port, then an email in a later field: the password class stops at the
    // closing quote, so nothing between them is mistaken for `user:pass@`.
    const json = '{"url":"http://host:8080","contact":"a@b.c"}';
    const out = redactSecrets(json);
    expect(out).toBe(json);
    expect(JSON.parse(out)).toEqual({ url: "http://host:8080", contact: "a@b.c" });
  });

  it("redacts a PEM private-key block, with or without its footer", () => {
    // The armor lines are built at runtime for the same reason as the Stripe
    // fixture above: a literal header followed by base64 reads as a real key.
    const armor = (word: string, label: string) => `-----${word} ${label}-----`;
    const key = [
      armor("BEGIN", "RSA PRIVATE KEY"),
      "MIIEow",
      "AAAA",
      armor("END", "RSA PRIVATE KEY"),
    ].join("\n");
    // Expected output also avoids literal armor: scanners can match across assertions.
    const redacted = `${armor("BEGIN", "PRIVATE KEY")}[REDACTED]${armor("END", "PRIVATE KEY")}`;
    expect(redactSecrets(`cert:\n${key}\nend`)).toBe(`cert:\n${redacted}\nend`);
    const truncated = [armor("BEGIN", "PRIVATE KEY"), "MIIEow", "cut off"].join("\n");
    expect(redactSecrets(truncated)).toBe(redacted);
  });
});

describe("applyCapturePolicy", () => {
  it("keeps result for allowlisted tools, redacted and truncated", () => {
    const state = { spentBytes: 0 };
    const r = applyCapturePolicy(
      {
        toolName: "download_traces",
        args: { traceId: "t" },
        result: "token ghp_" + "x".repeat(40) + " " + "y".repeat(9000),
      },
      state,
    );
    expect(r.result).toContain("ghp_[REDACTED]");
    expect((r.result as string).length).toBeLessThanOrEqual(8_192 + 1);
    expect(r.truncated).toBe(true);
    expect(r.withheld).toBeNull();
    expect(state.spentBytes).toBeGreaterThan(0);
  });
  it("withholds result for non-allowlisted tools but reports its size", () => {
    const r = applyCapturePolicy(
      { toolName: "bash", args: { command: "ls" }, result: "a".repeat(500) },
      { spentBytes: 0 },
    );
    expect(r.result).toBeUndefined();
    expect(r.outputBytes).toBe(500);
    expect(r.withheld).toBe("not-allowlisted");
  });
  it("degrades to size-only once the per-run budget is spent", () => {
    const state = { spentBytes: 262_144 };
    const r = applyCapturePolicy({ toolName: "download_traces", args: {}, result: "small" }, state);
    expect(r.result).toBeUndefined();
    expect(r.withheld).toBe("budget");
  });
  it("keeps a structured result structured, redacted by key", () => {
    // Allowlisted output is span data, which routinely carries credential-shaped
    // attributes; a structured result stays an object so a reader (the session
    // rebuild, the chat cards) can pick fields out of it.
    const r = applyCapturePolicy(
      {
        toolName: "download_traces",
        args: {},
        result: { spans: [{ attributes: { "db.password": "hunter2xx", "db.name": "app" } }] },
      },
      { spentBytes: 0 },
    );
    expect(r.result).toEqual({
      spans: [{ attributes: { "db.password": "[REDACTED]", "db.name": "app" } }],
    });
    expect(JSON.stringify(r.result)).not.toContain("hunter2xx");
  });

  it("bounds a structured result leaf by leaf, so a small field survives beside a large one", () => {
    const state = { spentBytes: 0 };
    const r = applyCapturePolicy(
      {
        toolName: "download_traces",
        args: {},
        result: { content: "x".repeat(10 * 1024), details: { resourceId: "d1" } },
      },
      state,
    );
    const result = r.result as { content: string; details: unknown };
    expect(result.content.length).toBeLessThan(10 * 1024);
    expect(result.content.endsWith("…")).toBe(true);
    // The step's allowance was used up by `content`; the sibling that follows
    // is marked, not silently dropped, and the object stays valid JSON.
    expect(r.truncated).toBe(true);
    expect(JSON.stringify(r.result).length).toBeLessThanOrEqual(8_192 + 64);
  });

  it("keeps a small structured field beside a large one when the step has room", () => {
    const r = applyCapturePolicy(
      {
        toolName: "download_traces",
        args: {},
        result: { content: "x".repeat(4 * 1024), details: { resourceId: "d1" } },
      },
      { spentBytes: 0 },
    );
    expect(r.result).toEqual({ content: "x".repeat(4 * 1024), details: { resourceId: "d1" } });
    expect(r.truncated).toBe(false);
  });

  it("keeps a non-allowlisted tool's output when the caller vouches for it (keepOutput)", () => {
    const r = applyCapturePolicy(
      {
        toolName: "create_alert",
        args: {},
        result: { details: { resourceId: "a1" } },
        keepOutput: true,
      },
      { spentBytes: 0 },
    );
    expect(r.result).toEqual({ details: { resourceId: "a1" } });
    expect(r.withheld).toBeNull();
    const withheld = applyCapturePolicy(
      { toolName: "create_alert", args: {}, result: { details: { resourceId: "a1" } } },
      { spentBytes: 0 },
    );
    expect(withheld.result).toBeUndefined();
    expect(withheld.withheld).toBe("not-allowlisted");
  });

  it("redacts a structured result by key, camelCase included", () => {
    const state = { spentBytes: 0 };
    const out = applyCapturePolicy(
      {
        toolName: "download_traces",
        args: {},
        result: {
          rows: [{ dbPassword: "hunter2", apiToken: 12345, note: "plain" }],
          Authorization: "Bearer abcdefghijklmnop",
          text: "AKIAIOSFODNN7EXAMPLE inline",
        },
      },
      state,
    );
    const text = JSON.stringify(out.result);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("12345");
    expect(text).not.toContain("abcdefghijklmnop");
    expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(text).toContain('"dbPassword":"[REDACTED]"');
    expect(text).toContain('"apiToken":"[REDACTED]"');
    expect(text).toContain('"note":"plain"');
    // The reported size is the tool's actual output, not the redacted text.
    const original = JSON.stringify({
      rows: [{ dbPassword: "hunter2", apiToken: 12345, note: "plain" }],
      Authorization: "Bearer abcdefghijklmnop",
      text: "AKIAIOSFODNN7EXAMPLE inline",
    });
    expect(out.outputBytes).toBe(Buffer.byteLength(original, "utf8"));
    expect(out.outputBytes).not.toBe(Buffer.byteLength(text, "utf8"));
  });

  it("redacts a camelCase credential key inside a JSON-shaped string result", () => {
    // A tool that returns `JSON.stringify(obj)` hands over the same document a
    // structured result would, but as text; the text patterns need an
    // `_`-separated name, so `apiToken` walked straight through. Parsing the
    // string and redacting it by key closes that gap.
    const out = applyCapturePolicy(
      {
        toolName: "download_traces",
        args: {},
        result: JSON.stringify({
          rows: [{ apiToken: "hunter2", dbPassword: 42, note: "plain" }],
          Authorization: "Bearer abcdefghijklmnop",
        }),
      },
      { spentBytes: 0 },
    );
    expect(out.result).not.toContain("hunter2");
    expect(out.result).not.toContain("42");
    expect(out.result).not.toContain("abcdefghijklmnop");
    expect(out.result).toContain('"note":"plain"');
    expect(JSON.parse(out.result as string).rows[0].apiToken).toBe("[REDACTED]");
  });

  it("keeps a JSON string result's own formatting when nothing in it is redacted", () => {
    const pretty = JSON.stringify({ rows: [{ id: 1, note: "plain" }] }, null, 2);
    const out = applyCapturePolicy(
      { toolName: "download_traces", args: {}, result: pretty },
      { spentBytes: 0 },
    );
    expect(out.result).toBe(pretty);
  });

  it("treats a string result that only looks like JSON as text", () => {
    const out = applyCapturePolicy(
      { toolName: "download_traces", args: {}, result: "{not json, TOKEN=abc123}" },
      { spentBytes: 0 },
    );
    expect(out.result).toBe("{not json, TOKEN=[REDACTED]}");
  });

  it("redacts a camelCase credential key inside a JSON-shaped string arg", () => {
    const r = applyCapturePolicy(
      {
        toolName: "bash",
        args: { body: JSON.stringify({ apiToken: "hunter2", plain: "kept" }) },
        result: "",
      },
      { spentBytes: 0 },
    );
    const body = (r.args as { body: string }).body;
    expect(body).not.toContain("hunter2");
    expect(body).toContain('"plain":"kept"');
  });

  it("withholds a result nested too deeply to walk instead of failing the step", () => {
    // JSON.parse accepts nesting far past what the recursive key walk can
    // handle; the walk used to throw a RangeError before the budget cut the
    // text, and the tool step was never persisted. The walk now stops at a
    // fixed depth (so the outcome does not depend on the runtime's stack
    // size) and both the string and the object forms degrade to the marker.
    const depth = 2_000;
    const text = "[".repeat(depth) + "]".repeat(depth);
    const asString = applyCapturePolicy(
      { toolName: "download_traces", args: {}, result: text },
      { spentBytes: 0 },
    );
    expect(asString.result).toBe("[REDACTED]");
    expect(asString.withheld).toBeNull();
    const asObject = applyCapturePolicy(
      { toolName: "download_traces", args: {}, result: JSON.parse(text) },
      { spentBytes: 0 },
    );
    expect(asObject.result).toBe("[REDACTED]");
  });

  it("redacts inside args too", () => {
    const r = applyCapturePolicy(
      {
        toolName: "bash",
        args: { command: "curl -H 'Authorization: Bearer abc.def.ghi'" },
        result: "",
      },
      { spentBytes: 0 },
    );
    expect(JSON.stringify(r.args)).toContain("Bearer [REDACTED]");
  });

  it("bounds and charges captured args, not just output", () => {
    // A `write` call carries its file body in args. Leaving args unbounded made
    // the budgets govern only the smaller half of what a step persists.
    const state = { spentBytes: 0 };
    const out = applyCapturePolicy(
      { toolName: "write", args: { path: "/a", contents: "x".repeat(50_000) }, result: "ok" },
      state,
      { perStepBytes: 1_000, perRunBytes: 10_000 },
    );
    const contents = (out.args as { contents: string }).contents;
    expect(contents.length).toBeLessThanOrEqual(1_001); // cap + ellipsis
    expect(state.spentBytes).toBeGreaterThan(0);
    expect(state.spentBytes).toBeLessThanOrEqual(10_000);
  });

  it("never spends past the run budget on the last step", () => {
    // Previously a step near the limit still captured a full perStepBytes,
    // pushing the run total over the cap it exists to enforce.
    const state = { spentBytes: 9_800 };
    applyCapturePolicy(
      { toolName: "download_traces", args: {}, result: "y".repeat(50_000) },
      state,
      { perStepBytes: 1_000, perRunBytes: 10_000 },
    );
    expect(state.spentBytes).toBeLessThanOrEqual(10_000);
  });

  it("never returns or charges more bytes than the budget for multibyte text", () => {
    // Cutting the byte buffer mid-codepoint made the decoder emit a 3-byte
    // U+FFFD for the fragment, so both the result and spentBytes overshot.
    for (const [perStepBytes, perRunBytes] of [
      [5, 5],
      [8, 100],
      [1_000, 1_006],
    ]) {
      const state = { spentBytes: 0 };
      const r = applyCapturePolicy(
        { toolName: "download_traces", args: {}, result: "😀".repeat(500) },
        state,
        { perStepBytes, perRunBytes },
      );
      expect(r.truncated).toBe(true);
      expect(Buffer.byteLength(r.result as string, "utf8")).toBeLessThanOrEqual(perStepBytes);
      expect(state.spentBytes).toBeLessThanOrEqual(perRunBytes);
      expect(r.result).not.toContain("�");
    }
    // Args leaves take the same path. The budget now also charges the `{`/`}`
    // and the `"command":` key (11 bytes total), so it needs headroom beyond
    // the multibyte content itself, unlike the result-only cases above.
    const state = { spentBytes: 0 };
    const r = applyCapturePolicy(
      { toolName: "bash", args: { command: "日本語".repeat(100) }, result: "" },
      state,
      { perStepBytes: 20, perRunBytes: 20 },
    );
    expect(Buffer.byteLength((r.args as { command: string }).command, "utf8")).toBeLessThanOrEqual(
      20,
    );
    expect(state.spentBytes).toBeLessThanOrEqual(20);
  });

  it("reports cut args as truncated, and keeps a small result beside large args", () => {
    // Before, a 20 KB `bash` command cut to the step allowance came back with
    // `truncated: false`. Large args may take at most half of the step when
    // the result wants the rest, so the result — the created resource's id —
    // is not starved by a big spec or file body.
    const kept = applyCapturePolicy(
      { toolName: "download_traces", args: { q: "x".repeat(5_000) }, result: "rows" },
      { spentBytes: 0 },
      { perStepBytes: 1_000, perRunBytes: 100_000 },
    );
    expect(kept.truncated).toBe(true);
    expect(kept.result).toBe("rows");
    expect(kept.withheld).toBeNull();
    expect(Buffer.byteLength(JSON.stringify(kept.args), "utf8")).toBeLessThanOrEqual(1_000);

    // When both args and result are large, each side gets half; a result with
    // no allowance left at all (a spent run budget) is withheld, never "".
    const both = applyCapturePolicy(
      { toolName: "download_traces", args: { q: "x".repeat(5_000) }, result: "y".repeat(5_000) },
      { spentBytes: 0 },
      { perStepBytes: 1_000, perRunBytes: 100_000 },
    );
    expect(both.truncated).toBe(true);
    expect((both.result as string).length).toBeGreaterThan(400);
    expect(Buffer.byteLength(JSON.stringify(both.args), "utf8")).toBeLessThanOrEqual(520);
    const spent = applyCapturePolicy(
      { toolName: "download_traces", args: {}, result: "rows" },
      { spentBytes: 100_000 },
      { perStepBytes: 1_000, perRunBytes: 100_000 },
    );
    expect(spent.result).toBeUndefined();
    expect(spent.withheld).toBe("budget");

    const cutArgs = applyCapturePolicy(
      { toolName: "bash", args: { command: "x".repeat(5_000) }, result: "out" },
      { spentBytes: 0 },
      { perStepBytes: 1_000, perRunBytes: 100_000 },
    );
    expect(cutArgs.truncated).toBe(true);
    expect(cutArgs.withheld).toBe("not-allowlisted");

    const fits = applyCapturePolicy(
      { toolName: "download_traces", args: { q: "short" }, result: "rows" },
      { spentBytes: 0 },
      { perStepBytes: 1_000, perRunBytes: 100_000 },
    );
    expect(fits).toMatchObject({ result: "rows", truncated: false, withheld: null });
  });

  it("redacts positional SQL table cells in both args and structured results", () => {
    const table = {
      columns: [{ name: "trace_id" }, "db_password", "metadata['api_key']"],
      rows: [
        ["t1", "hunter2", "plain-secret-value"],
        ["t2", "", null],
      ],
    };
    const out = applyCapturePolicy(
      { toolName: "download_traces", args: table, result: table },
      { spentBytes: 0 },
    );
    const expected = {
      columns: [{ name: "trace_id" }, "db_password", "metadata['api_key']"],
      rows: [
        ["t1", "[REDACTED]", "[REDACTED]"],
        ["t2", "", null],
      ],
    };
    expect(out.args).toEqual(expected);
    expect(out.result).toEqual(expected);
  });

  it("redacts {key, value} attribute pairs in both args and structured results", () => {
    const payload = {
      attributes: [
        { key: "x-api-key", value: "plain-secret-value" },
        { key: "db.password", value: { stringValue: "hunter2" } },
        { key: "env", value: "prod" },
        { key: "api_key", value: "" },
        { key: "token", value: null },
      ],
    };
    const out = applyCapturePolicy(
      { toolName: "download_traces", args: payload, result: payload },
      { spentBytes: 0 },
    );
    const expected = {
      attributes: [
        { key: "x-api-key", value: "[REDACTED]" },
        { key: "db.password", value: "[REDACTED]" },
        { key: "env", value: "prod" },
        { key: "api_key", value: "" },
        { key: "token", value: null },
      ],
    };
    expect(out.args).toEqual(expected);
    expect(out.result).toEqual(expected);
  });

  it("leaves empty and null credential values alone in args and structured results", () => {
    const payload = { apiKey: null, secret: "", password: "hunter2" };
    const out = applyCapturePolicy(
      { toolName: "create_alert", args: payload, result: payload, keepOutput: true },
      { spentBytes: 0 },
    );
    const expected = { apiKey: null, secret: "", password: "[REDACTED]" };
    expect(out.args).toEqual(expected);
    expect(out.result).toEqual(expected);
  });

  it("sizes redacted credential entries by the marker rather than the raw secret", () => {
    const out = applyCapturePolicy(
      {
        toolName: "bash",
        args: { credentials: { blob: "x".repeat(5_000) }, note: "y".repeat(200) },
        result: "",
      },
      { spentBytes: 0 },
      { perStepBytes: 200, perRunBytes: 200 },
    );
    const args = out.args as Record<string, unknown>;
    expect(args.credentials).toBe("[REDACTED]");
    expect(typeof args.note).toBe("string");
    expect((args.note as string).endsWith("…")).toBe(true);
  });

  it("keeps JSON string results valid without redacting bare key, sort_key, paging tokens, or empty values", () => {
    const payload = {
      attributes: [
        { key: "x-api-key", value: "plain-secret-value" },
        { key: "env", value: "prod" },
      ],
      sort_key: "created_at",
      next_page_token: "c2tpcC0xMDA",
      password: null,
      api_key: "",
    };
    const out = applyCapturePolicy(
      { toolName: "download_traces", args: {}, result: JSON.stringify(payload) },
      { spentBytes: 0 },
    );
    expect(JSON.parse(out.result as string)).toEqual({
      ...payload,
      attributes: [
        { key: "x-api-key", value: "[REDACTED]" },
        { key: "env", value: "prod" },
      ],
    });
  });

  it("shares one step allowance across every args leaf and the result", () => {
    // A per-leaf cap let an args object exceed perStepBytes by a multiple of
    // its leaf count — five 1 KB leaves under a 1 KB step cap kept all 5 KB.
    const state = { spentBytes: 0 };
    const out = applyCapturePolicy(
      {
        toolName: "download_traces",
        args: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}`, "x".repeat(5_000)])),
        result: "y".repeat(5_000),
      },
      state,
      { perStepBytes: 1_000, perRunBytes: 100_000 },
    );
    // Captured content only — a "[withheld: budget]" placeholder is metadata
    // saying nothing was kept, not content, and is not charged.
    const argBytes = Object.values(out.args as Record<string, string>)
      .filter((v) => !v.startsWith("[withheld:"))
      .reduce((n, v) => n + Buffer.byteLength(v, "utf8"), 0);
    const resultBytes = Buffer.byteLength((out.result as string | undefined) ?? "", "utf8");
    expect(argBytes + resultBytes).toBeLessThanOrEqual(1_000);
  });

  it("redacts a value by its key, not just by matching its shape", () => {
    // The other redaction tests use values that independently look like a
    // secret (a token shape, or a colon-form "key":"value" once serialised).
    // An ordinary value under a credential-shaped key has no such shape of
    // its own for redactSecrets to catch once the two are separated.
    const r = applyCapturePolicy(
      { toolName: "bash", args: { password: "hunter2" }, result: "" },
      { spentBytes: 0 },
    );
    const args = r.args as Record<string, string>;
    expect(args.password).toBe("[REDACTED]");
    expect(Object.keys(args)).toEqual(["password"]); // the key itself survives
  });

  it("redacts a credential-shaped key at any depth, whatever the value's type", () => {
    const r = applyCapturePolicy(
      { toolName: "bash", args: { db: { connection: { passwd: 123 } } }, result: "" },
      { spentBytes: 0 },
    );
    const args = r.args as { db: { connection: { passwd: unknown } } };
    expect(args.db.connection.passwd).toBe("[REDACTED]");
  });

  it("recognizes a credential key regardless of separator or camelCase", () => {
    const r = applyCapturePolicy(
      {
        toolName: "bash",
        args: {
          apiKey: "abc",
          API_KEY: "def",
          "api-key": "ghi",
          dbPassword: "jkl",
          plain: "kept",
        },
        result: "",
      },
      { spentBytes: 0 },
    );
    const args = r.args as Record<string, string>;
    expect(args.apiKey).toBe("[REDACTED]");
    expect(args.API_KEY).toBe("[REDACTED]");
    expect(args["api-key"]).toBe("[REDACTED]");
    expect(args.dbPassword).toBe("[REDACTED]");
    expect(args.plain).toBe("kept");
  });

  it("charges a long key against the budget like any other content", () => {
    // Previously only string VALUES were charged; an arbitrarily long key
    // name cost nothing, so a tiny value under a huge key still fit whole.
    const longKey = "x".repeat(100);
    const state = { spentBytes: 0 };
    const out = applyCapturePolicy(
      { toolName: "bash", args: { [longKey]: "v" }, result: "" },
      state,
      { perStepBytes: 50, perRunBytes: 50 },
    );
    expect(JSON.stringify(out.args)).not.toContain(longKey);
    expect(out.truncated).toBe(true);
    expect(state.spentBytes).toBeLessThanOrEqual(50);
    expect(() => JSON.parse(JSON.stringify(out.args))).not.toThrow();
  });

  it("charges structural bytes for numeric and boolean payloads, not just strings", () => {
    // Before, only string leaves were charged: a 100,000-number array came
    // back at ~590 KB serialized with spentBytes=0 and truncated=false.
    const payloads = [
      { nums: Array.from({ length: 100_000 }, (_, i) => i) },
      { flags: Array.from({ length: 100_000 }, (_, i) => i % 2 === 0) },
    ];
    for (const args of payloads) {
      const state = { spentBytes: 0 };
      const budget = { perStepBytes: 2_000, perRunBytes: 2_000 };
      const out = applyCapturePolicy({ toolName: "bash", args, result: "" }, state, budget);
      const serializedBytes = Buffer.byteLength(JSON.stringify(out.args), "utf8");
      expect(serializedBytes).toBeLessThanOrEqual(budget.perStepBytes + BUDGET_SLACK_BYTES);
      expect(out.truncated).toBe(true);
      expect(state.spentBytes).toBeGreaterThan(0);
    }
  });

  it("stays valid, parseable JSON when the budget runs out in the middle of a mixed object", () => {
    const state = { spentBytes: 0 };
    const out = applyCapturePolicy(
      {
        toolName: "bash",
        args: {
          a: "x".repeat(200),
          b: 12345,
          c: [1, 2, 3, "y".repeat(200)],
          d: { nested: "z".repeat(200) },
          e: "kept only if room remains",
        },
        result: "",
      },
      state,
      { perStepBytes: 300, perRunBytes: 300 },
    );
    expect(() => JSON.parse(JSON.stringify(out.args))).not.toThrow();
    expect(out.truncated).toBe(true);
    expect(state.spentBytes).toBeLessThanOrEqual(300);
  });

  it("leaves one sentinel, not one per ancestor, when the budget runs out deep inside nested args", () => {
    const state = { spentBytes: 0 };
    const budget = { perStepBytes: 120, perRunBytes: 120 };
    const args = {
      outer: [[["x".repeat(500), "never"], "never"], "never"],
      after: "never",
    };
    const out = applyCapturePolicy({ toolName: "bash", args, result: "" }, state, budget);
    const serialized = JSON.stringify(out.args);
    expect(serialized.match(/\[withheld: budget\]/g)?.length ?? 0).toBe(1);
    // Entries are charged smallest first: the short `after` survives, and
    // every "never" inside the oversized `outer` is gone.
    expect((out.args as { after: string }).after).toBe("never");
    expect(JSON.stringify((out.args as { outer: unknown }).outer)).not.toContain("never");
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(
      budget.perStepBytes + BUDGET_SLACK_BYTES,
    );
    expect(out.truncated).toBe(true);
  });

  it("bounds a quote- and backslash-heavy string by its escaped size, so the cap holds", () => {
    const state = { spentBytes: 0 };
    const budget = { perStepBytes: 200, perRunBytes: 200 };
    const args = { cmd: '"\\'.repeat(400) };
    const out = applyCapturePolicy({ toolName: "bash", args, result: "" }, state, budget);
    expect(Buffer.byteLength(JSON.stringify(out.args), "utf8")).toBeLessThanOrEqual(
      budget.perStepBytes,
    );
    expect(state.spentBytes).toBeLessThanOrEqual(budget.perRunBytes);
    expect(out.truncated).toBe(true);
  });
});

describe("boundedText", () => {
  it("bounds by UTF-8 bytes, marker included, without splitting a code point", () => {
    for (const [text, label] of [
      ["x".repeat(20_000), "ascii"],
      ["汉".repeat(20_000), "cjk"],
      ["😀".repeat(20_000), "emoji"],
    ] as const) {
      const out = boundedText(text, 16_384);
      expect(Buffer.byteLength(out, "utf8"), label).toBeLessThanOrEqual(16_384);
      expect(out.endsWith("…"), label).toBe(true);
      expect(out, label).not.toContain("\uFFFD");
    }
  });

  it("takes the key walk when the text is a JSON document", () => {
    const out = boundedText('{"apiToken":"review-dummy-secret","keep":"plain"}', 16_384);
    expect(out).not.toContain("review-dummy-secret");
    expect(out).toContain("[REDACTED]");
    expect(out).toContain('"keep":"plain"');
  });

  it("redacts before it cuts, and leaves a short text alone", () => {
    expect(boundedText("token=ghp_" + "a".repeat(40) + " tail", 16_384)).toBe(
      "token=[REDACTED] tail",
    );
    expect(boundedText("plain", 16_384)).toBe("plain");
  });
});

describe("redactValue", () => {
  it("blanks credential-shaped keys at any depth and redacts string leaves", () => {
    expect(
      redactValue({
        apiToken: "review-dummy-secret",
        nested: { dbPassword: 12345, note: "plain", text: "AKIAIOSFODNN7EXAMPLE inline" },
        list: [{ Authorization: "Bearer abcdefghijklmnop" }],
      }),
    ).toEqual({
      apiToken: "[REDACTED]",
      nested: { dbPassword: "[REDACTED]", note: "plain", text: "AKIA[REDACTED] inline" },
      list: [{ Authorization: "[REDACTED]" }],
    });
  });

  it("redacts a bare string like a leaf: a JSON document by key, prose by pattern", () => {
    const out = redactValue('{"password":"review-dummy-secret","note":"plain"}') as string;
    expect(out).not.toContain("review-dummy-secret");
    expect(out).toContain("[REDACTED]");
    expect(out).toContain('"note":"plain"');
    expect(redactValue("token=ghp_" + "a".repeat(40))).toBe("token=[REDACTED]");
  });

  it("passes scalars through and degrades an unwalkable value to the marker", () => {
    expect(redactValue("as-is")).toBe("as-is");
    expect(redactValue(7)).toBe(7);
    const depth = 2_000;
    expect(redactValue(JSON.parse("[".repeat(depth) + "]".repeat(depth)))).toBe("[REDACTED]");
  });
});

describe("CREDENTIAL_KEY", () => {
  it.each([
    "proxy-authorization",
    "apiKey",
    "x-api-key",
    "openai.api_key",
    "client_secret",
    "refreshToken",
    "set-cookie",
    "cookies",
    "passphrase",
    "secret_key",
    "signingKey",
    "encryption.key",
    "decryptionKey",
    "master_key",
    "auth_key",
    "ssh_key",
    "hmac-key",
    "http.request.header.authorization",
    "arrayElement(metadata, 'api_key')",
  ])("%s is a credential", (key) => {
    expect(CREDENTIAL_KEY.test(key)).toBe(true);
  });

  it.each([
    "prompt_tokens",
    "llm.usage.total_tokens",
    "llm.token_count.prompt",
    "token_count",
    "token_type",
    "key",
    "sort_key",
    "evaluation_key",
    "group_key",
    "idempotency_key",
    "secret_name",
    "monkey",
    "author",
    "session_id",
    "next_cursor",
    "next_page_token",
    "pageToken",
  ])("%s is not a credential", (key) => {
    expect(CREDENTIAL_KEY.test(key)).toBe(false);
  });
});

describe("paging cursors", () => {
  const page = {
    data: [{ id: "cmh3xk2a90001qz8l5d2e7f4g" }],
    next_cursor: "cmh3xk2a90001qz8l5d2e7f4g",
    next_page_token: "c2tpcC0xMDA",
    access_token: "review-dummy-secret",
  };

  it("keeps a page's cursor readable so the caller can fetch the next page", () => {
    expect(redactValue(page)).toEqual({ ...page, access_token: "[REDACTED]" });
    const stored = applyCapturePolicy(
      { toolName: "list_datasets", args: {}, result: page, keepOutput: true },
      { spentBytes: 0 },
    ).result;
    const text = typeof stored === "string" ? stored : JSON.stringify(stored);
    expect(text).toContain('"next_cursor":"cmh3xk2a90001qz8l5d2e7f4g"');
    expect(text).toContain('"next_page_token":"c2tpcC0xMDA"');
    expect(text).not.toContain("review-dummy-secret");
  });
});

describe("redactValue options", () => {
  it("counts each replaced value and names the keys that lost one", () => {
    const tally = { redactions: 0 };
    const out = redactValue(
      { api_key: "k-1", note: "sk-abcdefghijklmnopqrstuv", password: null, n: 1 },
      { tally, redactedKeysField: "_redacted" },
    );
    expect(out).toEqual({
      api_key: "[REDACTED]",
      note: "sk-[REDACTED]",
      password: null,
      n: 1,
      _redacted: ["api_key", "note"],
    });
    expect(tally.redactions).toBe(2);
  });

  it("judges a {key, value} entry by its key and a table cell by its column", () => {
    expect(
      redactValue({
        attributes: [
          { key: "x-api-key", value: { stringValue: "abc" } },
          { key: "model", value: "m" },
        ],
        columns: [{ name: "trace_id" }, "metadata['api_key']"],
        rows: [["t1", "plain-secret-value"]],
      }),
    ).toEqual({
      attributes: [
        { key: "x-api-key", value: "[REDACTED]" },
        { key: "model", value: "m" },
      ],
      columns: [{ name: "trace_id" }, "metadata['api_key']"],
      rows: [["t1", "[REDACTED]"]],
    });
  });

  it("returns the value itself when there is nothing to redact", () => {
    const value = { a: [1, "two", { b: null }], embedded: '{"x":1}' };
    expect(redactValue(value)).toBe(value);
  });

  it("keeps a re-encoded JSON string valid JSON", () => {
    const out = redactValue('{"password":"hunter2xx","n":1}') as string;
    expect(JSON.parse(out)).toEqual({ password: "[REDACTED]", n: 1 });
  });

  it("keeps JSON strings valid and preserves non-secret keys, paging tokens, and empty credential values", () => {
    const payload = {
      attributes: [
        { key: "x-api-key", value: "plain-secret-value" },
        { key: "env", value: "prod" },
      ],
      sort_key: "created_at",
      next_page_token: "c2tpcC0xMDA",
      password: null,
      api_key: "",
    };
    const tally = { redactions: 0 };
    const out = redactValue(JSON.stringify(payload), { tally }) as string;
    expect(JSON.parse(out)).toEqual({
      ...payload,
      attributes: [
        { key: "x-api-key", value: "[REDACTED]" },
        { key: "env", value: "prod" },
      ],
    });
    expect(tally.redactions).toBe(1);

    const clean = JSON.stringify(
      {
        attributes: [{ key: "env", value: "prod" }],
        sort_key: "created_at",
        next_page_token: "c2tpcC0xMDA",
        password: null,
        api_key: "",
      },
      null,
      2,
    );
    const cleanTally = { redactions: 0 };
    expect(redactValue(clean, { tally: cleanTally })).toBe(clean);
    expect(cleanTally.redactions).toBe(0);

    const bounded = boundedText(JSON.stringify(payload), 16_384);
    expect(JSON.parse(bounded)).toEqual({
      ...payload,
      attributes: [
        { key: "x-api-key", value: "[REDACTED]" },
        { key: "env", value: "prod" },
      ],
    });
  });

  it("redacts crypto/auth *_key names and token-shaped values inside JSON while preserving non-secret *_key fields", () => {
    const liveKey = ["sk", "live", "abcdefghijklmnop"].join("_");
    const payload = {
      master_key: "plain-master-value",
      decryptionKey: "plain-decrypt-value",
      ssh_key: "plain-ssh-value",
      hmac_key: "plain-hmac-value",
      auth_key: "plain-auth-value",
      stripe_key: liveKey,
      evaluation_key: "eval_1",
      group_key: "loop:latency",
      idempotency_key: "idem_1",
    };
    const expected = {
      master_key: "[REDACTED]",
      decryptionKey: "[REDACTED]",
      ssh_key: "[REDACTED]",
      hmac_key: "[REDACTED]",
      auth_key: "[REDACTED]",
      stripe_key: "sk_live_[REDACTED]",
      evaluation_key: "eval_1",
      group_key: "loop:latency",
      idempotency_key: "idem_1",
    };

    expect(redactValue(payload)).toEqual(expected);
    expect(JSON.parse(redactValue(JSON.stringify(payload)) as string)).toEqual(expected);

    const captured = applyCapturePolicy(
      { toolName: "download_traces", args: payload, result: JSON.stringify(payload) },
      { spentBytes: 0 },
    );
    expect(captured.args).toEqual(expected);
    expect(JSON.parse(captured.result as string)).toEqual(expected);
  });
});

describe("redactSecrets credential shapes", () => {
  it.each([
    ["github_pat_" + "a".repeat(30), "github_pat_[REDACTED]"],
    ["xoxb-1234567890-abcdef", "xoxb-[REDACTED]"],
    ["jwt eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl", "jwt [REDACTED]"],
    [
      "https://x.test/a?api-version=1&sig=abc&code=xyz",
      "https://x.test/a?api-version=1&sig=[REDACTED]&code=[REDACTED]",
    ],
    ["https://x.test/hook?token=t0k3n&limit=5", "https://x.test/hook?token=[REDACTED]&limit=5"],
  ])("redacts %s", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });
});

describe("keys that need no name next to them", () => {
  const exampleGoogleKey = `AIza${"a".repeat(35)}`;

  it.each([
    ["a bare TraceRoot key", "key tr-0b5e2a1c-9d4f-4e1a-8c3b-7f6a5d4e3c2b in the log", "0b5e2a1c"],
    ["a bare Google key", `using ${exampleGoogleKey} now`, exampleGoogleKey.slice(0, 10)],
    ["Basic credentials", "Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA"],
    ["a Python dict", "{'api_key': 'plain-secret-value', 'n': 1}", "plain-secret-value"],
  ])("redacts %s", (_name, text, secret) => {
    const out = redactSecrets(text);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
  });

  it.each(["Basic instructions for setup", "a tr-trace-id and tr-1234", "AIza short"])(
    "keeps ordinary text: %s",
    (text) => {
      expect(redactSecrets(text)).toBe(text);
    },
  );
});

describe("secret query parameters", () => {
  it.each([
    "access-token",
    "refresh-token",
    "id-token",
    "auth-token",
    "client-secret",
    "access_token",
  ])("redacts %s in a URL", (name) => {
    const out = redactSecrets(`see https://api.example.test/cb?${name}=s3cr3tvalue1&page=2`);
    expect(out).not.toContain("s3cr3tvalue1");
    expect(out).toContain("page=2");
  });

  it("keeps a public client_id", () => {
    const url = "https://auth.example.test/authorize?client_id=public-app&page=2";
    expect(redactSecrets(url)).toBe(url);
  });
});

describe("redaction time", () => {
  // A long whitespace run after the `Authorization` separator, with no `Basic`
  // after it, is read in one pass, not once per point it could be split at.
  it.each([
    ["after the separator", `authorization:${" ".repeat(100_000)}x`],
    ["before a header array", `{"authorization":${" ".repeat(100_000)}["x"]}`],
    ["in a Python dict", `{'Authorization':${"\t".repeat(100_000)}'x'}`],
  ])("stays fast on long whitespace %s", (_name, text) => {
    const started = performance.now();
    redactSecrets(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  // `-` ends a word and continues a JWT segment, so every `-eyJ` in a long run
  // starts a candidate that reads to the end of the run before it fails.
  it("stays fast on a long run of dash-joined JWT headers with no dot", () => {
    const text = "-eyJFAKEfake".repeat(20_000);
    const started = performance.now();
    expect(redactSecrets(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
