import { describe, expect, it } from "vitest";
import { directoryVerification, parseCommaList } from "../directory-verification.js";

const get = (env: Parameters<typeof directoryVerification>[0], path: string) =>
  directoryVerification(env).fetch(new Request(`https://mcp.example.com${path}`));

describe("the OpenAI apps domain challenge", () => {
  const path = "/.well-known/openai-apps-challenge";

  it("serves the configured token as plain text", async () => {
    const response = await get({ MCP_OPENAI_APPS_CHALLENGE: " token-123 " }, path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await response.text()).toBe("token-123");
  });

  it("is not found when unset or blank", async () => {
    expect((await get({}, path)).status).toBe(404);
    expect((await get({ MCP_OPENAI_APPS_CHALLENGE: "  " }, path)).status).toBe(404);
  });
});

describe("the Google connected apps domain proof", () => {
  const path = "/.well-known/google-connected-apps";

  it("serves the configured tokens as JSON", async () => {
    const response = await get({ MCP_GOOGLE_CONNECTED_APPS_TOKENS: "tok-a, ,tok-b" }, path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await response.json()).toEqual({ verification_tokens: ["tok-a", "tok-b"] });
  });

  it("is not found when unset or blank", async () => {
    expect((await get({}, path)).status).toBe(404);
    expect((await get({ MCP_GOOGLE_CONNECTED_APPS_TOKENS: " , " }, path)).status).toBe(404);
  });
});

describe("parseCommaList", () => {
  it("trims entries and drops blanks", () => {
    expect(parseCommaList(" a.example , ,b.example,")).toEqual(["a.example", "b.example"]);
  });

  it("treats unset, empty and all-blank values as unset", () => {
    for (const raw of [undefined, "", " , ,"]) {
      expect(parseCommaList(raw)).toBeUndefined();
    }
  });
});
