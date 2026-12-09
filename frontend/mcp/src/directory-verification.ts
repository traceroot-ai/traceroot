import { Hono } from "hono";

/**
 * Domain verification for app directories, each in the form its directory
 * reads: the OpenAI token as plain text, the Google tokens as a JSON list.
 * Both are answered directly (200, no redirect) and without a credential; an
 * unset value serves 404.
 */
export function directoryVerification(env: {
  MCP_OPENAI_APPS_CHALLENGE?: string;
  MCP_GOOGLE_CONNECTED_APPS_TOKENS?: string;
}): Hono {
  const routes = new Hono();
  const openaiChallenge = env.MCP_OPENAI_APPS_CHALLENGE?.trim();
  if (openaiChallenge) {
    routes.get("/.well-known/openai-apps-challenge", (c) =>
      c.body(openaiChallenge, 200, { "Content-Type": "text/plain; charset=utf-8" }),
    );
  }
  const googleTokens = parseCommaList(env.MCP_GOOGLE_CONNECTED_APPS_TOKENS);
  if (googleTokens) {
    routes.get("/.well-known/google-connected-apps", (c) =>
      c.json({ verification_tokens: googleTokens }),
    );
  }
  return routes;
}

/** Split a comma-separated list, dropping blanks; an empty result means unset. */
export function parseCommaList(raw: string | undefined): string[] | undefined {
  const items = (raw ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  return items.length > 0 ? items : undefined;
}
