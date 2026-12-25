import { describe, expect, it } from "vitest";
import { publicErrorMessage } from "../lib/public-error.ts";

describe("publicErrorMessage", () => {
  it("returns an Error's message unchanged when it is short and plain", () => {
    expect(publicErrorMessage(new Error("RCA agent produced no output"))).toBe(
      "RCA agent produced no output",
    );
  });

  it("stringifies a non-Error value", () => {
    expect(publicErrorMessage("plain string failure")).toBe("plain string failure");
    expect(publicErrorMessage(404)).toBe("404");
  });

  it("keeps only the first line — later lines are usually a stack trace or provider dump", () => {
    const err = new Error("connection refused\n    at Socket.connect (net.js:123)\n    at ...");
    expect(publicErrorMessage(err)).toBe("connection refused");
  });

  it("redacts a credential-shaped value the same way persisted tool I/O is", () => {
    const err = new Error(
      "upstream auth failed: sk-abcdefghijklmnopqrstuvwxyz0123456789\nretrying in 5s",
    );
    const result = publicErrorMessage(err);
    expect(result).toBe("upstream auth failed: sk-[REDACTED]");
    expect(result).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("caps the result well short of a UI string: 200 bytes of UTF-8, marker included", () => {
    const err = new Error("x".repeat(500));
    const result = publicErrorMessage(err);
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(200);
    expect(result.endsWith("…")).toBe(true);
  });

  it("never cuts inside a code point, so an emoji at the cap does not become a lone surrogate", () => {
    const result = publicErrorMessage(new Error("😀".repeat(300)));
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(200);
    expect(result).not.toContain("\uFFFD");
    expect(result.endsWith("…")).toBe(true);
  });

  it("blanks a credential-shaped key inside a JSON error body", () => {
    const result = publicErrorMessage(
      new Error(JSON.stringify({ error: "upstream", apiToken: "review-dummy-secret" })),
    );
    expect(result).not.toContain("review-dummy-secret");
    expect(result).toContain("upstream");
  });
});

describe("publicErrorMessage with a blank first line", () => {
  it("uses the first line that has text", () => {
    expect(publicErrorMessage(new Error("\nRetry failed: upstream 429\n    at x (y.js:1:1)"))).toBe(
      "Retry failed: upstream 429",
    );
    expect(publicErrorMessage(new Error("  \r\n\t\nsecond"))).toBe("second");
  });

  it("falls back to a fixed text when nothing in the message has text", () => {
    expect(publicErrorMessage(new Error("\n"))).toBe("unknown error");
    expect(publicErrorMessage(new Error(" \n \n"))).toBe("unknown error");
    expect(publicErrorMessage("")).toBe("unknown error");
  });
});

describe("publicErrorMessage line terminators", () => {
  it.each([
    ["\r", "first\rsecond"],
    ["\r\n", "first\r\nsecond"],
    ["U+2028", "first\u2028second"],
    ["U+2029", "first\u2029second"],
    ["\n", "first\nsecond"],
  ])("keeps only the first line when lines are separated by %s", (_name, raw) => {
    expect(publicErrorMessage(new Error(raw))).toBe("first");
  });

  it("trims the line it keeps", () => {
    expect(publicErrorMessage(new Error("  \r\n  first  \r\nsecond"))).toBe("first");
  });

  it("skips lines with only whitespace on them, whatever ends them", () => {
    expect(publicErrorMessage(new Error("\uFEFF\u00A0\t\v\f\u3000\n  text \u00A0\r\nnext"))).toBe(
      "text",
    );
    expect(publicErrorMessage(new Error("\r\r\n\u2028 \u2029\ttext\u2029next"))).toBe("text");
    expect(publicErrorMessage(new Error("\u2028 \u2029 \r\v"))).toBe("unknown error");
  });

  it("finds the first line with text in a long message", () => {
    const raw = `${"\n \r\n".repeat(1_000)}Retry failed\n${"    at frame (file.js:1:1)\n".repeat(10_000)}`;
    expect(publicErrorMessage(new Error(raw))).toBe("Retry failed");
  });
});

describe("publicErrorMessage credential names with nothing before the last word", () => {
  const SECRET = "review-dummy-secret";

  it.each([
    // JSON fragments, a Python dict and YAML.
    [`"apiToken": "${SECRET}"`, `"apiToken": "[REDACTED]"`],
    [`"dbPassword": "${SECRET}",`, `"dbPassword": "[REDACTED]",`],
    [`'clientSecret': '${SECRET}'`, `'clientSecret': '[REDACTED]'`],
    [`apiToken: ${SECRET}`, "apiToken: [REDACTED]"],
    [`secretKey: ${SECRET}`, "secretKey: [REDACTED]"],
    // Assignments, quoted or not.
    [`accessToken=${SECRET}`, "accessToken=[REDACTED]"],
    [`apiKey="${SECRET}"`, 'apiKey="[REDACTED]"'],
    [`export dbPassword='${SECRET}'`, "export dbPassword='[REDACTED]'"],
    [`dbPassword=${SECRET}&tail`, "dbPassword=[REDACTED]"],
    // A query string, a status before a body, a body cut short.
    [
      `GET https://api.example.test/x?apiToken=${SECRET}&page=2`,
      "GET https://api.example.test/x?apiToken=[REDACTED]&page=2",
    ],
    [
      `400 {"error":{"message":"bad","apiToken":"${SECRET}"}}`,
      '400 {"error":{"message":"bad","apiToken":"[REDACTED]"}}',
    ],
    [`{"apiToken": "${SECRET}", "x":`, '{"apiToken": "[REDACTED]", "x":'],
    [`{"apiToken": "${SECRET}`, '{"apiToken": "[REDACTED]"'],
    // Other names with nothing before the last word.
    [`ClientSecret: ${SECRET}`, "ClientSecret: [REDACTED]"],
    [`APIKey=${SECRET}`, "APIKey=[REDACTED]"],
    [`apikey: ${SECRET}`, "apikey: [REDACTED]"],
    [`accesstoken=${SECRET}`, "accesstoken=[REDACTED]"],
    [`DBPASSWORD=${SECRET}`, "DBPASSWORD=[REDACTED]"],
    // A capital or an acronym before a glued word, and a word in capitals
    // after a lowercase letter.
    [`Apikey: ${SECRET}`, "Apikey: [REDACTED]"],
    [`Accesskey=${SECRET}`, "Accesskey=[REDACTED]"],
    [`"Secretkey": "${SECRET}"`, '"Secretkey": "[REDACTED]"'],
    [`Privatekey: ${SECRET}`, "Privatekey: [REDACTED]"],
    [`APIkey=${SECRET}`, "APIkey=[REDACTED]"],
    [`APItoken: ${SECRET}`, "APItoken: [REDACTED]"],
    [`apiKEY=${SECRET}`, "apiKEY=[REDACTED]"],
    [`ApiKEY: ${SECRET}`, "ApiKEY: [REDACTED]"],
    [`dbPASSWORD: ${SECRET}`, "dbPASSWORD: [REDACTED]"],
    [`ApiPassWord=${SECRET}`, "ApiPassWord=[REDACTED]"],
    // A scheme word in front of the value.
    [`apiToken: Token ${SECRET}`, "apiToken: [REDACTED]"],
  ])("redacts %j", (line, expected) => {
    for (const prefix of ["", "\n", "\r\n"]) {
      expect(publicErrorMessage(new Error(prefix + line))).toBe(expected);
    }
  });

  it.each([
    [`Authorization: ${SECRET}`, "Authorization: [REDACTED]"],
    [`Authorization: Token ${SECRET}`, "Authorization: [REDACTED]"],
    [
      `401 {"headers":{"authorization":"${SECRET}"}}`,
      '401 {"headers":{"authorization":"[REDACTED]"}}',
    ],
  ])("redacts an Authorization value with no Bearer or Basic scheme: %j", (line, expected) => {
    expect(publicErrorMessage(new Error(line))).toBe(expected);
  });

  it.each([
    [`HTTP_AUTHORIZATION=${SECRET}`, "HTTP_AUTHORIZATION=[REDACTED]"],
    [`http_authorization: ${SECRET}`, "http_authorization: [REDACTED]"],
    [
      `401 {"headers":{"Authorization":["${SECRET}"]}}`,
      '401 {"headers":{"Authorization":["[REDACTED]"]}}',
    ],
    [
      `"http.request.header.authorization": ["${SECRET}"]`,
      '"http.request.header.authorization": ["[REDACTED]"]',
    ],
  ])("redacts an Authorization value after a `_` or in a header array: %j", (line, expected) => {
    expect(publicErrorMessage(new Error(line))).toBe(expected);
  });

  it.each([
    [`"api_token": "${SECRET}"`, '"api_token": [REDACTED]'],
    [`api-token: ${SECRET}`, "api-token: [REDACTED]"],
    [`API_KEY=${SECRET}`, "API_KEY=[REDACTED]"],
    [`x-api-key: ${SECRET}`, "x-api-key: [REDACTED]"],
    [`"X-Api-Key": "${SECRET}"`, '"X-Api-Key": [REDACTED]'],
    [`Authorization: Bearer ${SECRET}`, "Authorization: Bearer [REDACTED]"],
    [
      `{"Authorization": "Bearer ${SECRET}", "x": 1`,
      '{"Authorization": "Bearer [REDACTED]", "x": 1',
    ],
    ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "Authorization: Basic [REDACTED]"],
    [`accessToken: Bearer ${SECRET}`, "accessToken: Bearer [REDACTED]"],
    [
      `GET https://api.example.test/x?api_key=${SECRET}&page=2`,
      "GET https://api.example.test/x?api_key=[REDACTED]&page=2",
    ],
    [
      `GET https://api.example.test/x?apiKey=${SECRET}&page=2`,
      "GET https://api.example.test/x?apiKey=[REDACTED]&page=2",
    ],
    [
      `GET https://api.example.test/x?accessToken=${SECRET}`,
      "GET https://api.example.test/x?accessToken=[REDACTED]",
    ],
    [`{"apiToken": "${SECRET}"}`, '{"apiToken":"[REDACTED]"}'],
  ])("redacts %j as before", (line, expected) => {
    expect(publicErrorMessage(new Error(line))).toBe(expected);
  });

  it.each([
    "tokens: 4096",
    "maxTokens: 4096",
    "outputTokens=12",
    "tokenizer: cl100k_base",
    "secretary: Alice",
    "keyboard: us",
    "monkey=business",
    "hotkey: ctrl+k",
    "HOTKEY: ctrl+k",
    "Turnkey: yes",
    "nextPageToken: c2tpcC0xMDA",
    "nextPagetoken: c2tpcC0xMDA",
    "grant_type=authorization_code",
    "passwordHash: bcrypt",
    "No API key for provider: anthropic",
    "Authorization failed for user u1",
  ])("keeps %j", (raw) => {
    expect(publicErrorMessage(new Error(raw))).toBe(raw);
  });

  it("still blanks the other credential keys of a JSON line", () => {
    for (const body of [
      { licenseKey: 12345, session: "sess-dummy", ok: "kept" },
      { apiToken: 'ab"cd', session: "sess-dummy", ok: "kept" },
    ]) {
      const out = publicErrorMessage(new Error(JSON.stringify(body)));
      expect(out).not.toContain("12345");
      expect(out).not.toContain("cd");
      expect(out).not.toContain("sess-dummy");
      expect(out).toContain("kept");
    }
  });

  it("blanks a value the cap cut through, and keeps the result under the cap", () => {
    const pad = (n: number) => "x".repeat(n);
    for (const [line, expected] of [
      [`${pad(150)} "apiToken": "${SECRET.repeat(5)}"`, `${pad(150)} "apiToken": "[REDACTED]"`],
      [`${pad(150)} apiToken=${SECRET.repeat(5)}`, `${pad(150)} apiToken=[REDACTED]`],
      [`${pad(185)} apiKey=${SECRET}`, `${pad(185)} apiKey=[RED…`],
    ]) {
      const out = publicErrorMessage(new Error(line));
      expect(out).toBe(expected);
      expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(200);
    }
  });

  it("gives the same text when applied to its own result, as the worker does", () => {
    const token = "Zq7Xw9KpLm4Vb8Nr".repeat(3);
    const shown = (raw: string) => publicErrorMessage(new Error(raw));
    // A Bearer value the cap cut through comes out as `[REDACTED]…`.
    for (const [raw, expected] of [
      [
        `${".".repeat(171)} Authorization: Bearer ${token}`,
        `${".".repeat(171)} Authorization: [REDACTED]…`,
      ],
      [
        `${".".repeat(173)} accessToken: Bearer ${token}`,
        `${".".repeat(173)} accessToken: [REDACTED]…`,
      ],
      [
        `${"中".repeat(57)} Authorization: Bearer ${token}`,
        `${"中".repeat(57)} Authorization: [REDACTED]…`,
      ],
    ]) {
      expect(shown(raw)).toBe(expected);
      expect(shown(expected)).toBe(expected);
    }
    // And any other cut across the cap.
    for (const line of [
      `Authorization: Bearer ${token}`,
      `accessToken: Bearer ${token}`,
      `Authorization: ${token}`,
      `"apiToken": "${token}"`,
      `apiToken=${token}`,
      `"authorization": ["${token}"]`,
      `HTTP_AUTHORIZATION=${token}`,
      `Apikey: ${token}`,
    ]) {
      for (const pad of [".", "中"]) {
        for (let n = 0; n * Buffer.byteLength(pad, "utf8") <= 205; n++) {
          const once = shown(`${pad.repeat(n)} ${line}`);
          expect(shown(once)).toBe(once);
        }
      }
    }
  });
});
