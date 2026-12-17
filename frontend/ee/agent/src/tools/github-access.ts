import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { agentInternalSecret } from "../internal-secret.js";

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
    execute: async (_, params): Promise<AgentToolResult<undefined>> => {
      // 1. Get installation token from UI service (pass repo to resolve correct installation)
      const tokenRes = await fetch(
        `${uiBaseUrl}/api/github/token?repo=${encodeURIComponent(params.repo)}`,
        {
          headers: {
            "x-workspace-id": workspaceId,
            "X-Internal-Secret": agentInternalSecret(),
          },
        },
      );

      // Only a 404 means no installation covers the repo owner. Any other
      // status is a failure to mint the token (GitHub refused, misconfiguration),
      // and asking the user to install an app they already have would mislead.
      if (tokenRes.status === 404) {
        const owner = params.repo.split("/")[0];
        return {
          content: [
            {
              type: "text",
              text: `No GitHub App installed for ${owner}.\n\nPlease ask the user to install the GitHub App on ${owner} at /settings/github`,
            },
          ],
          details: undefined,
        };
      }
      if (!tokenRes.ok) {
        return {
          content: [
            {
              type: "text",
              text: `Could not get a GitHub token for ${params.repo} (HTTP ${tokenRes.status}). The GitHub App installation could not issue a token; try again later.`,
            },
          ],
          details: undefined,
        };
      }

      const { token } = await tokenRes.json();

      // 2. Check if installation has access to this repo
      const repoRes = await fetch(`https://api.github.com/repos/${params.repo}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github.v3+json",
          "User-Agent": "TraceRoot-Agent",
        },
      });

      if (repoRes.ok) {
        const repoData = await repoRes.json();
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
        return {
          content: [
            {
              type: "text",
              text: `GitHub API error: ${repoRes.status}\n\n${await repoRes.text()}`,
            },
          ],
          details: undefined,
        };
      }
    },
  };
}
