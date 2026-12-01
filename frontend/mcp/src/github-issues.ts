/**
 * Files feedback as a GitHub issue through a GitHub App installation: the
 * shared GitHub App auth buys an installation token, cached here until shortly
 * before it expires, and the token files the issue. An open issue with the
 * same title and label gets a comment instead of a second issue.
 */
import { createPrivateKey } from "node:crypto";
import { getInstallationToken } from "@traceroot/github/auth";

export const FEEDBACK_REPO = "traceroot-ai/traceroot";
/** Already exists in the repo; issues are triaged from it before anyone acts. */
export const FEEDBACK_LABEL = "needs approval";

const API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 10_000;
// A cached installation token is replaced this long before GitHub expires it.
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

export interface GitHubAppConfig {
  appId: string;
  /** PEM; a one-line value with literal \n is accepted. */
  privateKey: string;
  installationId: string;
}

/** Thrown for a GitHub answer that is not a success; `status` is GitHub's. */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    what: string,
  ) {
    super(`GitHub ${what} failed (${status})`);
    this.name = "GitHubError";
  }
}

/**
 * The GitHub App settings from the environment, or undefined when none is set.
 * A partial or malformed set fails at startup rather than silently filing nothing.
 */
export function parseGitHubAppConfig(
  env: Readonly<Record<string, string | undefined>>,
): GitHubAppConfig | undefined {
  const appId = env.MCP_FEEDBACK_GITHUB_APP_ID?.trim() ?? "";
  const pem = env.MCP_FEEDBACK_GITHUB_APP_PRIVATE_KEY?.trim() ?? "";
  const installationId = env.MCP_FEEDBACK_GITHUB_INSTALLATION_ID?.trim() ?? "";
  const set = [appId, pem, installationId].filter((value) => value !== "").length;
  if (set === 0) return undefined;
  if (set < 3) {
    throw new Error(
      "MCP_FEEDBACK_GITHUB_APP_ID, MCP_FEEDBACK_GITHUB_APP_PRIVATE_KEY and MCP_FEEDBACK_GITHUB_INSTALLATION_ID must be set together",
    );
  }
  if (!/^\d+$/.test(appId) || !/^\d+$/.test(installationId)) {
    throw new Error(
      "MCP_FEEDBACK_GITHUB_APP_ID and MCP_FEEDBACK_GITHUB_INSTALLATION_ID must be numeric",
    );
  }
  // Parsed once here only so a bad key fails at startup; an env file often
  // carries a PEM on one line with literal \n.
  createPrivateKey(pem.replace(/\\n/g, "\n"));
  return { appId, privateKey: pem, installationId };
}

interface Issue {
  number: number;
  html_url: string;
}

export class GitHubIssues {
  private cached?: { token: string; expiresAt: number };
  /**
   * The call in progress for each title. A second call with that title waits
   * for it and comments on its issue, so concurrent calls in this process do
   * not both search, miss, and file. Another server process can still file a
   * duplicate; that is tolerated, since the label means a person triages it.
   */
  private readonly inFlight = new Map<string, Promise<Issue>>();

  constructor(private readonly config: GitHubAppConfig) {}

  /**
   * File `body` under `title`, or comment on the open labelled issue that
   * already has that exact title. Returns the issue's URL.
   */
  async fileOrComment(title: string, body: string): Promise<string> {
    const ahead = this.inFlight.get(title);
    const mine = (async () => {
      const existing = (await ahead?.catch(() => undefined)) ?? (await this.findOpen(title));
      if (existing) {
        await this.call(
          "POST",
          `/repos/${FEEDBACK_REPO}/issues/${existing.number}/comments`,
          "comment",
          { body },
        );
        return existing;
      }
      return (await this.call("POST", `/repos/${FEEDBACK_REPO}/issues`, "issue creation", {
        title,
        body,
        labels: [FEEDBACK_LABEL],
      })) as Issue;
    })();
    this.inFlight.set(title, mine);
    try {
      return (await mine).html_url;
    } finally {
      if (this.inFlight.get(title) === mine) this.inFlight.delete(title);
    }
  }

  private async findOpen(title: string): Promise<Issue | undefined> {
    // Search matches words, so the exact title is compared afterwards; quotes
    // would end the phrase early.
    const phrase = title.replace(/"/g, " ");
    const q = `repo:${FEEDBACK_REPO} is:issue is:open label:"${FEEDBACK_LABEL}" in:title "${phrase}"`;
    const found = (await this.call(
      "GET",
      `/search/issues?q=${encodeURIComponent(q)}&per_page=20`,
      "issue search",
    )) as { items?: (Issue & { title: string })[] };
    return found.items?.find((item) => item.title === title);
  }

  private async token(): Promise<string> {
    if (this.cached && this.cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) {
      return this.cached.token;
    }
    const { installationId, appId, privateKey } = this.config;
    const minted = await getInstallationToken(
      installationId,
      appId,
      privateKey,
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    );
    this.cached = { token: minted.token, expiresAt: Date.parse(minted.expires_at) };
    return minted.token;
  }

  private async call(method: string, path: string, what: string, body?: unknown) {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "traceroot-mcp",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GitHubError(response.status, what);
    }
    return response.json();
  }
}
