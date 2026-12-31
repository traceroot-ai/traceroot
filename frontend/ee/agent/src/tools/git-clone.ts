import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExecResult, Executor } from "../executors/interface.js";
import { cloneInWorker } from "./isolated-clone.js";
import { agentInternalSecret } from "../internal-secret.js";
import { MAX_TOKEN_BYTES, discardBody, readJson } from "./read-body.js";

const schema = Type.Object({
  label: Type.String({ description: "Brief description of what you're cloning" }),
  repo: Type.String({ description: "Repository in 'owner/repo' format" }),
  ref: Type.Optional(
    Type.String({ description: "Branch, tag, or commit SHA (default: default branch)" }),
  ),
});

/**
 * GitHub owner/repo: both segments allow only letters, digits, `.`, `_`, `-`.
 */
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/**
 * Characters git forbids in a ref name (`git check-ref-format`): ASCII control
 * characters, space, and ~ ^ : ? * [ \\. Everything else — including + = @ ,
 * which appear in real branch names — is allowed. This is a denylist rather
 * than an allowlist because the value never reaches a shell: it travels to git
 * through the environment (see executors/git-clone-command.ts), so the job here
 * is to reject refs git itself would reject, not to guess at shell safety.
 */
// eslint-disable-next-line no-control-regex
const REF_FORBIDDEN_RE = /[\x00-\x20\x7f~^:?*[\\]/;

export function isValidRepo(repo: string): boolean {
  return REPO_RE.test(repo);
}

export function isValidRef(ref: string): boolean {
  if (ref.length === 0 || REF_FORBIDDEN_RE.test(ref)) return false;
  // A leading dash would be parsed by git as an option rather than a ref.
  if (ref.startsWith("-")) return false;
  if (ref.includes("..") || ref.includes("@{")) return false;
  if (ref === "@" || ref.endsWith(".") || ref.endsWith("/")) return false;

  // Each slash-separated component must be non-empty, must not start with a
  // dot, and must not end with .lock — this is what rejects "/main", "a//b",
  // "a/.b" and "a/b.lock".
  return ref
    .split("/")
    .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

/** What the Docker CLI prints when the container was deleted or has stopped. */
const CONTAINER_GONE = /No such container|container \S+ is not running/i;

/** Seconds each step after the clone may take. */
const FOLLOW_UP_TIMEOUT = 30;

/**
 * Whether the provider says the sandbox does not exist. Not every executor
 * notices, so isReady() can still be true. A provider can also answer 404 for a
 * single command it has forgotten, so trust this only for the checkout check.
 */
function isSandboxNotFound(error: unknown): boolean {
  const { statusCode, status, code } = (error ?? {}) as Record<string, unknown>;
  return status === 404 || (statusCode === 404 && code === undefined);
}

export function createGitCloneTool(
  workspaceId: string,
  uiBaseUrl: string,
  executor: Executor,
  createCloneExecutor?: () => Executor,
): AgentTool<typeof schema> {
  return {
    name: "git_clone",
    label: "Clone repository",
    description:
      "Clone a GitHub repository into the sandbox. Uses the user's GitHub App installation for authentication. After cloning, use bash/read to explore the code and the github_* tools for commit and pull request history.",
    parameters: schema,
    execute: async (_, params, signal): Promise<AgentToolResult<undefined>> => {
      // Validate before touching the network or the sandbox. These values reach
      // a path on disk and (via cloneRepo) the git CLI, so reject anything
      // outside the expected character sets rather than trying to escape it.
      if (!isValidRepo(params.repo)) {
        return {
          content: [
            {
              type: "text",
              text: `Invalid repository "${params.repo}". Expected 'owner/repo' using letters, digits, '.', '_' or '-'.`,
            },
          ],
          details: undefined,
        };
      }
      if (params.ref !== undefined && !isValidRef(params.ref)) {
        return {
          content: [
            {
              type: "text",
              text: `Invalid ref "${params.ref}". Expected a branch, tag, or commit SHA using letters, digits, '.', '_', '/' or '-'.`,
            },
          ],
          details: undefined,
        };
      }

      // Ensure sandbox is ready
      if (!executor.isReady()) {
        await executor.init();
      }

      // 1. Get installation token (pass repo to resolve correct installation for org repos)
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
              text: "No GitHub App installed. Cannot clone private repositories.",
            },
          ],
          details: undefined,
        };
      }

      const { token, github_username } = await readJson(tokenRes, MAX_TOKEN_BYTES, signal);

      // 2. Prepare clone
      const workDir = executor.getWorkspacePath();
      const repoPath = params.repo.replaceAll("/", "_");
      const clonePath = `${workDir}/repos/${repoPath}`;

      // 3. Ensure repos dir exists
      await executor.exec(`mkdir -p ${workDir}/repos`);

      // 4. Authenticate only in a new private worker. The conversation sandbox
      // receives a validated repository archive, including its Git metadata;
      // no installation token is passed to any session executor operation.
      const warnings: string[] = [];
      try {
        if (!createCloneExecutor) throw new Error("Isolated clone worker is unavailable");
        const cloneResult = await cloneInWorker(
          executor,
          createCloneExecutor,
          `https://github.com/${params.repo}.git`,
          clonePath,
          {
            ref: params.ref,
            username: "x-access-token",
            password: token,
          },
          signal,
        );
        if (cloneResult.cleanupWarning) warnings.push(cloneResult.cleanupWarning);
      } catch (err) {
        signal?.throwIfAborted();
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: `Clone failed:\n${msg.replaceAll(token, "[REDACTED]")}`,
            },
          ],
          details: undefined,
        };
      }

      // The checkout is in place from here on, so a failing step below is a
      // warning. Reporting it as a failure would send the agent to clone again,
      // which is only right when the sandbox itself is gone.
      const followUp = async (
        command: string,
        options: { env?: Record<string, string>; isCheckoutCheck?: boolean } = {},
      ) => {
        let result: ExecResult;
        try {
          result = await executor.exec(command, {
            env: options.env,
            timeout: FOLLOW_UP_TIMEOUT,
            signal,
          });
        } catch (error) {
          signal?.throwIfAborted();
          if (!executor.isReady()) throw error;
          if (options.isCheckoutCheck && isSandboxNotFound(error)) throw error;
          const stderr = error instanceof Error ? error.message : String(error);
          return { stdout: "", stderr, code: 1 };
        }
        signal?.throwIfAborted();
        return result;
      };
      // 5. Get commit info
      const commitInfo = await followUp(`cd "${clonePath}" && git log -1 --format="%h %s"`);
      const commit = commitInfo.code === 0 ? commitInfo.stdout.trim() : "";
      if (!commit) warnings.push("the commit could not be read");

      // 6. Commit identity for any local commits. No credential is stored in
      // the sandbox: GitHub reads go through the host-side github_* tools.
      const name = github_username || "TraceRoot Agent";
      const email = github_username
        ? `${github_username}@users.noreply.github.com`
        : "agent@traceroot.ai";
      const identity = await followUp(
        `git config --global user.name "$GIT_NAME" && git config --global user.email "$GIT_EMAIL"`,
        { env: { GIT_NAME: name, GIT_EMAIL: email } },
      );
      if (identity.code !== 0) warnings.push("the git identity could not be set");

      // Not every executor notices a deleted sandbox: Docker reports it as a
      // failed command. Look for the checkout before vouching for it, and call
      // it lost only when that is certain: a check that timed out or could not
      // connect says nothing about the checkout.
      let advice = "The checkout is available; do not retry the clone.";
      if (!commit || identity.code !== 0) {
        const check = await followUp(
          `if test -d "${clonePath}"; then echo present; else echo missing; fi`,
          { isCheckoutCheck: true },
        );
        const found = check.code === 0 ? check.stdout.trim() : "";
        if (found === "missing" || (check.code !== 0 && CONTAINER_GONE.test(check.stderr))) {
          return {
            content: [
              {
                type: "text",
                text: "Clone failed:\nThe sandbox was lost right after the clone, and the checkout with it.",
              },
            ],
            details: undefined,
          };
        }
        if (found !== "present") {
          const reason = check.stderr.trim().slice(0, 300) || "no answer from the sandbox";
          advice = `The clone finished, but the checkout could not be checked (${reason}). Check that ${clonePath} exists before cloning again.`;
        }
      }

      return {
        content: [
          {
            type: "text",
            text: `Cloned ${params.repo} to ${clonePath}\n\nCommit: ${commit || "unknown"}\n${params.ref ? `Ref: ${params.ref}` : "(default branch)"}${warnings.length ? `\n\nWarning: ${warnings.join(". Separately, ")}. ${advice}` : ""}\n\nYou can now explore the code:\n  bash: ls ${clonePath}\n  bash: cat ${clonePath}/README.md\n  github_commits: repo ${params.repo}${params.ref ? `, ref ${params.ref}` : ""}\n  github_pulls: repo ${params.repo}, state closed`,
          },
        ],
        details: undefined,
      };
    },
  };
}
