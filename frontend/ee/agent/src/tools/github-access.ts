import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { agentInternalSecret } from "../internal-secret.js";
import { discardBody, readBody, readJson } from "./read-body.js";

const MAX_TOKEN_BYTES = 64 * 1024;
const MAX_REPO_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;

const schema = Type.Object({
  repo: Type.String({ description: "Repository in 'owner/repo' format" }),
});

export function createCheckGitHubAccessTool(
  workspaceId: string,
  uiBaseUrl: string,
): AgentTool<typeof schema> {
  return {
    name: "check_github_access",
    label: "Check GitHub access",
    description:
      "Check if your GitHub App installation has access to a repository. Use this before attempting to clone.",
    parameters: schema,
    execute: async (_, params, signal): Promise<AgentToolResult<undefined>> => {
      // 1. Get installation token from UI service (pass repo to resolve correct installation)
      const tokenRes = await fetch(
        `${uiBaseUrl}/api/github/token?repo=${encodeURIComponent(params.repo)}`,
        {
          headers: {
            "x-workspace-id": workspaceId,
            "X-Internal-Secret": agentInternalSecret(),
          },
          signal,
        },
      );

      if (!tokenRes.ok) {
        discardBody(tokenRes);
        return {
          content: [
            {
              type: "text",
              text: `No GitHub App installed.\n\nPlease ask the user to install the GitHub App at /settings/github`,
            },
          ],
          details: undefined,
        };
      }

      const { token } = await readJson(tokenRes, MAX_TOKEN_BYTES, signal);

      // 2. Check if installation has access to this repo
      const repoRes = await fetch(`https://api.github.com/repos/${params.repo}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github.v3+json",
          "User-Agent": "TraceRoot-Agent",
        },
        signal,
      });

      if (repoRes.ok) {
        const repoData = await readJson(repoRes, MAX_REPO_BYTES, signal);
        return {
          content: [
            {
              type: "text",
              text: `Access confirmed to ${params.repo}\n\nDefault branch: ${repoData.default_branch}\nYou can now use git_clone to clone this repository.`,
            },
          ],
          details: undefined,
        };
      } else if (repoRes.status === 404) {
        discardBody(repoRes);
        return {
          content: [
            {
              type: "text",
              text: `No access to ${params.repo}\n\nThe repository either doesn't exist or isn't included in the user's GitHub App installation.\n\nAsk the user to add this repository to their GitHub App at /settings/github`,
            },
          ],
          details: undefined,
        };
      } else {
        const { body } = await readBody(repoRes, MAX_ERROR_BYTES, signal);
        return {
          content: [
            {
              type: "text",
              text: `GitHub API error: ${repoRes.status}\n\n${body}`,
            },
          ],
          details: undefined,
        };
      }
    },
  };
}
