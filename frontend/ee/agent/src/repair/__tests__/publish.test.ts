/**
 * Publishing an approved repair against a fake GitHub that keeps its objects
 * (fake-github-git.ts): the order of the writes and their readback, every write
 * whose answer is lost, an existing branch or pull request, the approval or the
 * rollout going away, and changed pins or installation. The attempt store is a
 * stand-in that keeps what the publisher records.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPROVAL_REQUIRED_EVIDENCE,
  buildCandidateManifest,
  candidateManifestBytes,
  RepairEvidenceError,
  repairApprovalBinding,
  repairInputFromCheck,
  repairInputSha256,
  repairPublicationBranch,
  REPAIR_SEALED_EVIDENCE,
  type RepairAttemptInputV1,
  type RepairOriginalCase,
  type RepairPublication,
} from "@traceroot/core/repair-attempts";
import { gitBlobOid } from "../github-reader.js";
import {
  GithubRateLimited,
  GithubUnavailable,
  GithubWriteError,
  RepoWriter,
} from "../github-writer.js";
import { publishRepairAttempt, type PublishAttempt, type PublishDeps } from "../publish.js";
import { checkRepairStart } from "../start-check.js";
import {
  BASE,
  BRANCH,
  fixtureText,
  OWNER,
  ORIGINAL_CASE_FILE,
  REPO,
  REPOSITORY_ID,
  TOKEN,
} from "./fake-github.js";
import {
  fakeGithubGit,
  rateLimitAnswer,
  WRITE_TOKEN,
  type FakeGit,
  type FakeGitOptions,
  type GitStep,
  type RateLimit,
} from "./fake-github-git.js";

const ROUTER = fixtureText("src/router.mjs");
const FIXED = ROUTER.replace('tool: "refunds.lookup"', 'tool: "refunds.create"');
const ORIGINAL: RepairOriginalCase = JSON.parse(readFileSync(ORIGINAL_CASE_FILE, "utf8"));
const BRANCH_NAME = repairPublicationBranch("att_1");
const OTHER_COMMIT = "4444444444444444444444444444444444444444";
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

interface World {
  github: FakeGit;
  attempt: PublishAttempt;
  deps: PublishDeps;
  recorded: RepairPublication[];
  manifestBytes: Uint8Array;
  /** Whether the next `record` calls succeed (the lease still holds). */
  leaseHolds: boolean[];
}

let world: World;

async function setup(
  options: FakeGitOptions = {},
  change: { input?: (input: RepairAttemptInputV1) => RepairAttemptInputV1 } = {},
): Promise<World> {
  const github = fakeGithubGit(options);
  const check = await checkRepairStart(
    { repository: { owner: OWNER, name: REPO, baseRef: BRANCH }, baseSha: null, expect: null },
    { tokens: github.tokens, fetch: github.fetch },
  );
  if (check.status !== "ready") throw new Error(`${check.reason}: ${check.detail}`);
  const pinned = repairInputFromCheck({
    source: { traceId: "trace_1", spanId: null, findingId: null, signalId: null },
    check,
    originalCase: ORIGINAL,
  });
  const inputSha256 = repairInputSha256(pinned);
  const manifestBytes = candidateManifestBytes(
    buildCandidateManifest({
      baseSha: BASE,
      inputSha256,
      sourceRoots: pinned.recipe.sourceRoots,
      files: [
        { path: "src/router.mjs", base: Buffer.from(ROUTER), candidate: Buffer.from(FIXED) },
        { path: "src/notes.mjs", base: null, candidate: Buffer.from("export const n = 1;\n") },
      ],
    }),
  );
  const kinds = new Set<string>([...REPAIR_SEALED_EVIDENCE, ...APPROVAL_REQUIRED_EVIDENCE]);
  const receipts = [...kinds].map((kind, i) => ({
    kind,
    sha256: kind === "candidate_manifest" ? sha256(manifestBytes) : sha256(`evidence ${i}`),
    sizeBytes: kind === "candidate_manifest" ? manifestBytes.length : 100 + i,
    exitCode: kind.endsWith("_output") ? 0 : null,
    expiredAt: null,
  }));
  const input = change.input ? change.input(structuredClone(pinned)) : pinned;
  const base = {
    projectId: "proj_1",
    attemptId: "att_1",
    state: "publishing",
    inputSha256,
    inputVersion: 1,
    storedInput: input,
    input,
    receipts,
    evidenceExpired: false,
    publication: null,
  };
  const binding = repairApprovalBinding(
    { id: "att_1", state: "publishing", inputSha256, input, inputVersion: 1 },
    receipts,
    false,
  );
  const attempt: PublishAttempt = {
    ...base,
    approval: {
      version: 1,
      actorUserId: "u_approver",
      approvedAt: "2026-12-27T12:00:00.000Z",
      approvedRowVersion: 3,
      sessionId: null,
      binding,
    },
  };
  const recorded: RepairPublication[] = [];
  const leaseHolds: boolean[] = [];
  const deps: PublishDeps = {
    check: { tokens: github.tokens, fetch: github.fetch },
    writeTokens: github.writeTokens,
    fetch: github.fetch,
    evidence: {
      read: async ({ kind, sha256: digest }) => {
        if (kind !== "candidate_manifest") throw new RepairEvidenceError(404, "missing");
        if (sha256(manifestBytes) !== digest) throw new RepairEvidenceError(409, "digest");
        return manifestBytes;
      },
    },
    approverHasAccess: vi.fn(async () => true),
    record: vi.fn(async (publication: RepairPublication) => {
      const holds = leaseHolds.shift() ?? true;
      if (holds) recorded.push(publication);
      return holds;
    }),
    publicUrl: "https://app.example.test/",
    now: () => new Date("2026-12-27T13:00:00Z"),
  };
  return { github, attempt, deps, recorded, manifestBytes, leaseHolds };
}

function publish(
  w: World = world,
  options: Partial<Parameters<typeof publishRepairAttempt>[2]> = {},
) {
  return publishRepairAttempt(w.attempt, w.deps, {
    mode: "publish",
    deadlineMs: 60_000,
    authority: async () => null,
    ...options,
  });
}

/** The same attempt, read again with what the last run recorded (the next claim). */
function reclaimed(w: World): World {
  return { ...w, attempt: { ...w.attempt, publication: w.recorded.at(-1) ?? null } };
}

const writeRequests = (github: FakeGit) => github.requests.filter((r) => r.method !== "GET");

beforeEach(async () => {
  world = await setup();
});

describe("publishing an approved candidate", () => {
  it("writes blobs, a tree on the base, a commit on the base, a new branch and a pull request, in that order", async () => {
    const result = await publish();
    expect(result).toMatchObject({ outcome: "published", reason: null });
    const { github, recorded } = world;
    expect(github.writes).toEqual(["blob", "blob", "tree", "commit", "ref", "pull_request"]);

    const publication = result.publication!;
    const commit = github.commits.get(publication.commitSha!)!;
    expect(commit.parents).toEqual([BASE]);
    expect(commit.tree).toBe(publication.treeSha);
    expect(github.branches.get(BRANCH_NAME)).toBe(publication.commitSha);
    // Never a write to the base branch.
    expect(github.branches.get(BRANCH)).toBe(BASE);
    expect(publication).toMatchObject({
      branch: BRANCH_NAME,
      ref: { name: `refs/heads/${BRANCH_NAME}`, sha: publication.commitSha },
      pullRequest: {
        number: 1,
        url: `https://github.com/${OWNER}/${REPO}/pull/1`,
        headSha: publication.commitSha,
        baseRef: BRANCH,
      },
      reconciled: [],
    });
    // Each step was recorded before the next one started.
    expect(recorded.map((p) => [!!p.treeSha, !!p.commitSha, !!p.ref, !!p.pullRequest])).toEqual([
      [true, false, false, false],
      [true, true, false, false],
      [true, true, true, false],
      [true, true, true, true],
    ]);
  });

  it("builds the tree as the base with the candidate's files, byte for byte", async () => {
    const result = await publish();
    const tree = world.github.trees.get(result.publication!.treeSha!)!;
    const baseTree = world.github.trees.get(world.github.commits.get(BASE)!.tree)!;
    expect([...tree.keys()].sort()).toEqual([...baseTree.keys(), "src/notes.mjs"].sort());
    for (const [path, entry] of baseTree) {
      if (path !== "src/router.mjs") expect(tree.get(path)).toEqual(entry);
    }
    expect(world.github.blobs.get(tree.get("src/router.mjs")!.sha)!.toString()).toBe(FIXED);
    expect(tree.get("src/notes.mjs")).toEqual({
      mode: "100644",
      type: "blob",
      sha: gitBlobOid(Buffer.from("export const n = 1;\n")),
    });
  });

  it("opens the pull request with links to the attempt, the trace and the retained evidence", async () => {
    await publish();
    const pull = world.github.pulls[0];
    expect(pull.title).toBe(`Repair failing case ${world.attempt.input.originalAssertion.caseId}`);
    expect(pull.body).toContain(
      "[`att_1`](https://app.example.test/projects/proj_1/repairs/att_1)",
    );
    expect(pull.body).toContain(
      "[`trace_1`](https://app.example.test/projects/proj_1/traces?traceId=trace_1)",
    );
    expect(pull.body).toContain(`sha256:${sha256(world.manifestBytes)}`);
    const approval = world.attempt.approval as { binding: { seal: string } };
    expect(pull.body).toContain(approval.binding.seal);
    for (const receipt of world.attempt.receipts) expect(pull.body).toContain(receipt.sha256);
    expect(pull.body).toContain("It does not run the failing case");
    const commit = world.github.commits.get(world.github.branches.get(BRANCH_NAME)!)!;
    expect(commit.message).toContain("Verified by TraceRoot repair attempt att_1");
  });

  it("sends the publish token only to GitHub's API, only in the Authorization header", async () => {
    await publish();
    const { requests } = world.github;
    for (const request of requests) {
      expect(new URL(request.url).origin).toBe("https://api.github.com");
      expect(request.url).not.toContain(WRITE_TOKEN);
      expect(request.body ?? "").not.toContain(WRITE_TOKEN);
      expect(request.body ?? "").not.toContain(TOKEN);
    }
    // Every write carries the publish token; the read-only token never writes.
    expect(
      writeRequests(world.github).every((r) => r.authorization === `Bearer ${WRITE_TOKEN}`),
    ).toBe(true);
  });

  it("asks for the publish token of the pinned repository id, not only its name", async () => {
    const asked: unknown[] = [];
    const tokens = world.deps.writeTokens;
    world.deps.writeTokens = async (repository, signal) => {
      asked.push(repository);
      return tokens(repository, signal);
    };
    expect((await publish()).outcome).toBe("published");
    expect(asked).toEqual([{ owner: OWNER, name: REPO, id: REPOSITORY_ID }]);
  });

  it("answers published again, writing nothing, when the pull request is already recorded", async () => {
    await publish();
    const again = reclaimed(world);
    const writes = world.github.writes.length;
    expect(await publish(again)).toMatchObject({ outcome: "published" });
    expect(world.github.writes).toHaveLength(writes);
  });
});

describe("a write whose answer is lost", () => {
  it.each(["blob", "tree", "commit", "ref", "pull_request"] as const)(
    "is reconciled at the %s step: one branch, one pull request",
    async (step) => {
      const w = await setup({ loseAnswer: [step] });
      const result = await publish(w);
      expect(result.outcome).toBe("published");
      expect(w.github.pulls).toHaveLength(1);
      expect([...w.github.branches.keys()].filter((b) => b !== BRANCH)).toEqual([BRANCH_NAME]);
      expect(w.github.branches.get(BRANCH_NAME)).toBe(result.publication!.commitSha);
      expect(w.github.pulls[0].headSha).toBe(result.publication!.commitSha);
      if (step !== "blob") expect(result.publication!.reconciled).toEqual([step]);
      if (step === "commit") {
        // The lost commit is unreachable: no branch or pull request names it.
        expect(w.github.commits.size).toBe(3);
      }
    },
  );

  it("is retried by the next claim when GitHub stays down, which finishes without writing twice", async () => {
    const w = await setup({ failWrites: ["pull_request"] });
    const first = await publish(w);
    expect(first).toMatchObject({ outcome: "retry", reason: "github_unavailable" });
    expect(first.publication?.ref?.sha).toBe(first.publication?.commitSha);
    w.github.failing.clear();
    const second = await publish(reclaimed(w));
    expect(second.outcome).toBe("published");
    expect(w.github.writes.filter((s) => s === "ref")).toHaveLength(1);
    expect(w.github.writes.filter((s) => s === "commit")).toHaveLength(1);
    expect(w.github.pulls).toHaveLength(1);
  });

  it("adopts the pull request a lost run opened but could not record", async () => {
    const w = await setup();
    w.leaseHolds.push(true, true, true, false);
    const first = await publish(w);
    expect(first).toMatchObject({ outcome: "retry", reason: "lease_lost" });
    expect(w.github.pulls).toHaveLength(1);
    const second = await publish(reclaimed(w));
    expect(second).toMatchObject({ outcome: "published" });
    expect(second.publication!.reconciled).toEqual(["pull_request"]);
    expect(w.github.pulls).toHaveLength(1);
  });
});

describe("a GitHub rate limit", () => {
  const PATHS: Record<GitStep, string> = {
    blob: "/git/blobs",
    tree: "/git/trees",
    commit: "/git/commits",
    ref: "/git/refs",
    pull_request: "/pulls",
    close_pull_request: "/pulls/1",
  };

  it.each([
    ["a secondary limit (403) on the pull request", "pull_request", "secondary", 403],
    ["the primary limit (403) on the branch", "ref", "primary", 403],
    ["a secondary limit (429) on the pull request", "pull_request", "secondary", 429],
    ["the primary limit (429) on the tree", "tree", "primary", 429],
  ] as const)(
    "is retried by a later claim, never blocked: %s",
    async (_label, step, kind, status) => {
      const limit: RateLimit = { kind, status };
      const w = await setup({ rateLimited: { [step]: limit } });
      const first = await publish(w);
      expect(first).toMatchObject({ outcome: "retry", reason: "github_unavailable" });
      // A refused write did not happen: it is not sent again at once nor marked reconciled.
      const sent = w.github.requests.filter(
        (r) => r.method === "POST" && new URL(r.url).pathname.endsWith(PATHS[step]),
      );
      expect(sent).toHaveLength(1);
      expect(first.publication?.reconciled ?? []).toEqual([]);

      w.github.limited.clear();
      const second = await publish(reclaimed(w));
      expect(second.outcome).toBe("published");
      expect(w.github.writes.filter((s) => s === "commit")).toHaveLength(1);
      expect(w.github.writes.filter((s) => s === "ref")).toHaveLength(1);
      expect(w.github.pulls).toHaveLength(1);
    },
  );

  it.each([
    ["a secondary limit (403)", { kind: "secondary", status: 403 }],
    ["the primary limit (429)", { kind: "primary", status: 429 }],
  ] as Array<[string, RateLimit]>)(
    "is retried, never blocked, when it stops the start check's workflow read: %s",
    async (_label, limit) => {
      const w = await setup();
      let limited = true;
      const check = w.deps.check.fetch;
      w.deps.check = {
        ...w.deps.check,
        fetch: (async (input: string | URL, init?: RequestInit) =>
          limited && new URL(String(input)).pathname.includes("/actions/workflows/")
            ? rateLimitAnswer(limit)
            : check(input, init)) as typeof fetch,
      };
      expect(await publish(w)).toMatchObject({ outcome: "retry", reason: "github_unavailable" });
      expect(writeRequests(w.github)).toEqual([]);
      limited = false;
      expect((await publish(reclaimed(w))).outcome).toBe("published");
    },
  );

  it.each([
    ["a 429", 429, {}],
    ["a 403 with retry-after", 403, { "retry-after": "60" }],
    ["a 403 with no requests left", 403, { "x-ratelimit-remaining": "0" }],
  ] as Array<[string, number, Record<string, string>]>)(
    "is not sent again at once when %s answers with a page that is not JSON",
    async (_label, status, headers) => {
      const w = await setup();
      let creates = 0;
      const fetch = w.deps.fetch;
      w.deps.fetch = (async (input: string | URL, init?: RequestInit) => {
        if (init?.method === "POST" && new URL(String(input)).pathname.endsWith("/pulls")) {
          creates += 1;
          return new Response("<html><body>Too many requests</body></html>", {
            status,
            headers: { "content-type": "text/html", ...headers },
          });
        }
        return fetch(input, init);
      }) as typeof fetch;
      const first = await publish(w);
      expect(first).toMatchObject({ outcome: "retry", reason: "github_unavailable" });
      expect(creates).toBe(1);
      expect(first.publication?.reconciled ?? []).toEqual([]);
    },
  );
});

describe("what GitHub already holds", () => {
  it("refuses a branch of the attempt's name that it did not create, before writing", async () => {
    const w = await setup({ branches: { [BRANCH_NAME]: OTHER_COMMIT } });
    expect(await publish(w)).toMatchObject({ outcome: "blocked", reason: "branch_mismatch" });
    expect(w.github.writes).toEqual([]);
    expect(w.github.branches.get(BRANCH_NAME)).toBe(OTHER_COMMIT);
  });

  it("refuses the branch when it moved after the commit was recorded, and never force-updates it", async () => {
    const w = await setup({ failWrites: ["ref"] });
    await publish(w);
    w.github.failing.clear();
    w.github.branches.set(BRANCH_NAME, OTHER_COMMIT);
    expect(await publish(reclaimed(w))).toMatchObject({
      outcome: "blocked",
      reason: "branch_mismatch",
    });
    expect(w.github.branches.get(BRANCH_NAME)).toBe(OTHER_COMMIT);
  });

  it("adopts a duplicate pull request on the approved commit instead of opening another", async () => {
    const w = await setup({ failWrites: ["pull_request"] });
    const first = await publish(w);
    w.github.failing.clear();
    w.github.pulls.push({
      number: 7,
      state: "open",
      head: BRANCH_NAME,
      headSha: first.publication!.commitSha!,
      base: BRANCH,
      repoId: REPOSITORY_ID,
      title: "t",
      body: "",
    });
    const second = await publish(reclaimed(w));
    expect(second).toMatchObject({ outcome: "published" });
    expect(second.publication!.pullRequest!.number).toBe(7);
    expect(second.publication!.reconciled).toEqual(["pull_request"]);
    expect(w.github.pulls).toHaveLength(1);
  });

  it("refuses a pull request from the branch on another commit", async () => {
    const w = await setup({ failWrites: ["pull_request"] });
    await publish(w);
    w.github.failing.clear();
    w.github.pulls.push({
      number: 7,
      state: "open",
      head: BRANCH_NAME,
      headSha: OTHER_COMMIT,
      base: BRANCH,
      repoId: REPOSITORY_ID,
      title: "t",
      body: "",
    });
    const result = await publish(reclaimed(w));
    expect(result).toMatchObject({ outcome: "blocked", reason: "pull_request_mismatch" });
    expect(w.github.pulls).toHaveLength(1);
    // Someone else's pull request is left as it is: only TraceRoot's own text is withdrawn.
    expect(w.github.pulls[0]).toMatchObject({ state: "open", body: "" });
    expect(result.publication!.mismatchedPullRequest ?? null).toBeNull();
    expect(w.github.writes).not.toContain("close_pull_request");
  });

  /** Someone pushes an unreviewed commit onto the attempt's branch as the pull request is asked for. */
  const pushAsOpened = (w: World): string => {
    const foreign = "6".repeat(40);
    const fetch = w.deps.fetch;
    w.deps.fetch = (async (input: string | URL, init?: RequestInit) => {
      if (init?.method === "POST" && new URL(String(input)).pathname.endsWith("/pulls")) {
        const commitSha = w.recorded.at(-1)!.commitSha!;
        w.github.commits.set(foreign, {
          tree: w.github.commits.get(commitSha)!.tree,
          parents: [commitSha],
          message: "unreviewed",
        });
        w.github.branches.set(BRANCH_NAME, foreign);
      }
      return fetch(input, init);
    }) as typeof fetch;
    return foreign;
  };

  it("records and closes a pull request GitHub opened on a commit pushed as it was asked for, withdrawing its claim", async () => {
    const w = await setup();
    const foreign = pushAsOpened(w);
    const result = await publish(w);
    expect(result).toMatchObject({ outcome: "blocked", reason: "pull_request_mismatch" });
    expect(result.detail).toMatch(/#1/);
    expect(result.publication!.pullRequest).toBeNull();
    expect(result.publication!.mismatchedPullRequest).toEqual({
      number: 1,
      url: `https://github.com/${OWNER}/${REPO}/pull/1`,
      headSha: foreign,
      baseRef: BRANCH,
      closed: true,
    });
    // Recorded before it is closed, so a stop between the two still leaves the record.
    expect(w.recorded.slice(-2).map((p) => p.mismatchedPullRequest?.closed)).toEqual([false, true]);
    expect(w.github.pulls).toHaveLength(1);
    expect(w.github.pulls[0]).toMatchObject({ state: "closed", headSha: foreign });
    expect(w.github.pulls[0].body).not.toMatch(/TraceRoot verified/);
    expect(w.github.pulls[0].body).toContain(
      "[`att_1`](https://app.example.test/projects/proj_1/repairs/att_1)",
    );
  });

  it("closes it on the next claim when GitHub failed the close, even when only reconciling", async () => {
    const w = await setup({ failWrites: ["close_pull_request"] });
    pushAsOpened(w);
    const first = await publish(w);
    expect(first).toMatchObject({ outcome: "retry", reason: "github_unavailable" });
    expect(first.publication!.mismatchedPullRequest).toMatchObject({ number: 1, closed: false });
    expect(w.github.pulls[0].state).toBe("open");
    w.github.failing.clear();
    const second = await publish(reclaimed(w), { mode: "reconcile" });
    expect(second).toMatchObject({ outcome: "blocked", reason: "pull_request_mismatch" });
    expect(second.publication!.mismatchedPullRequest).toMatchObject({ number: 1, closed: true });
    expect(w.github.pulls).toHaveLength(1);
    expect(w.github.pulls[0].state).toBe("closed");
    expect(w.github.pulls[0].body).not.toMatch(/TraceRoot verified/);
  });

  it("records and closes its own pull request found on another commit after the create's answer was lost", async () => {
    const w = await setup({ loseAnswer: ["pull_request"] });
    const foreign = pushAsOpened(w);
    const result = await publish(w);
    expect(result).toMatchObject({ outcome: "blocked", reason: "pull_request_mismatch" });
    expect(result.publication!.mismatchedPullRequest).toMatchObject({
      number: 1,
      headSha: foreign,
      closed: true,
    });
    expect(w.github.pulls).toHaveLength(1);
    expect(w.github.pulls[0].state).toBe("closed");
    expect(w.github.pulls[0].body).not.toMatch(/TraceRoot verified/);
  });

  it("opens no pull request once the recorded branch was moved to someone else's commit", async () => {
    const w = await setup({ failWrites: ["pull_request"] });
    const first = await publish(w);
    expect(first.outcome).toBe("retry");
    const commitSha = first.publication!.commitSha!;
    expect(first.publication!.ref?.sha).toBe(commitSha);
    w.github.failing.clear();
    // Someone with push access puts an unreviewed commit on the attempt's branch.
    const foreign = "6".repeat(40);
    w.github.commits.set(foreign, {
      tree: w.github.commits.get(commitSha)!.tree,
      parents: [commitSha],
      message: "unreviewed",
    });
    w.github.branches.set(BRANCH_NAME, foreign);
    expect(await publish(reclaimed(w))).toMatchObject({
      outcome: "blocked",
      reason: "branch_mismatch",
    });
    expect(w.github.pulls).toHaveLength(0);
    expect(w.github.branches.get(BRANCH_NAME)).toBe(foreign);
  });

  it("opens its own pull request next to one from the branch into another base", async () => {
    const w = await setup({ failWrites: ["pull_request"] });
    const first = await publish(w);
    w.github.failing.clear();
    w.github.pulls.push({
      number: 9,
      state: "open",
      head: BRANCH_NAME,
      headSha: first.publication!.commitSha!,
      base: "develop",
      repoId: REPOSITORY_ID,
      title: "t",
      body: "",
    });
    const second = await publish(reclaimed(w));
    expect(second).toMatchObject({ outcome: "published" });
    expect(second.publication!.pullRequest).toMatchObject({ number: 2, baseRef: BRANCH });
    expect(w.github.pulls.map((p) => [p.number, p.base])).toEqual([
      [9, "develop"],
      [2, BRANCH],
    ]);
  });

  it("retries, never blocks, while GitHub says the pull request exists but does not list it yet", async () => {
    const w = await setup({ loseAnswer: ["pull_request"], laggingLists: 3 });
    const first = await publish(w);
    expect(first).toMatchObject({ outcome: "retry", reason: "pull_request_unlisted" });
    expect(w.github.pulls).toHaveLength(1);
    const second = await publish(reclaimed(w));
    expect(second).toMatchObject({ outcome: "published" });
    expect(second.publication!.pullRequest!.number).toBe(1);
    expect(second.publication!.reconciled).toEqual(["pull_request"]);
    expect(w.github.pulls).toHaveLength(1);
  });

  it("refuses a tree GitHub built differently, writing no commit, branch or pull request", async () => {
    const w = await setup({ corruptTree: true });
    const result = await publish(w);
    expect(result).toMatchObject({ outcome: "blocked", reason: "tree_mismatch" });
    expect(w.github.writes).toEqual(["blob", "blob", "tree"]);
    expect(result.publication).toBeNull();
  });
});

describe("writing only while the approval, the pins and the rollout hold", () => {
  it("writes nothing once the member who approved lost access", async () => {
    const w = await setup();
    w.deps.approverHasAccess = async () => false;
    expect(await publish(w)).toMatchObject({ outcome: "blocked", reason: "approval_revoked" });
    expect(writeRequests(w.github)).toEqual([]);
  });

  it("only records what exists after the approval is revoked mid-publication", async () => {
    const w = await setup({ failWrites: ["pull_request"] });
    await publish(w);
    w.github.failing.clear();
    const after = reclaimed(w);
    after.deps = { ...after.deps, approverHasAccess: async () => false };
    const result = await publish(after);
    expect(result).toMatchObject({ outcome: "blocked", reason: "approval_revoked" });
    expect(result.publication?.ref?.name).toBe(`refs/heads/${BRANCH_NAME}`);
    expect(w.github.pulls).toHaveLength(0);
  });

  it("only reconciles when the rollout is off: records a pull request that exists, writes none", async () => {
    const w = await setup();
    w.leaseHolds.push(true, true, true, false);
    await publish(w);
    const writes = w.github.writes.length;
    const off = { reason: "repairs_disabled", detail: "off" };
    const result = await publish(reclaimed(w), { mode: "reconcile", reconcileReason: off });
    expect(result).toMatchObject({ outcome: "published" });
    expect(result.publication!.reconciled).toEqual(["pull_request"]);
    expect(w.github.writes).toHaveLength(writes);

    const fresh = await setup();
    expect(await publish(fresh, { mode: "reconcile", reconcileReason: off })).toMatchObject({
      outcome: "blocked",
      reason: "repairs_disabled",
      publication: null,
    });
    expect(writeRequests(fresh.github)).toEqual([]);
  });

  it("refuses a changed proof: an approval of another result", async () => {
    const w = await setup();
    const approval = w.attempt.approval as { binding: Record<string, unknown> };
    w.attempt.approval = { ...approval, binding: { ...approval.binding, seal: "0".repeat(64) } };
    expect(await publish(w)).toMatchObject({ outcome: "blocked", reason: "approval_stale" });
    expect(writeRequests(w.github)).toEqual([]);
  });

  it("refuses a changed candidate: retained bytes that are not the approved manifest", async () => {
    const w = await setup();
    w.deps.evidence = {
      read: async () => {
        throw new RepairEvidenceError(409, "digest");
      },
    };
    expect(await publish(w)).toMatchObject({ outcome: "blocked", reason: "evidence_missing" });
    expect(writeRequests(w.github)).toEqual([]);
  });

  it("refuses a base no longer on its branch", async () => {
    let forcePushed = false;
    const w = await setup({
      respond: (rest) =>
        forcePushed && rest.startsWith("/compare/")
          ? Response.json({ status: "diverged" })
          : undefined,
    });
    forcePushed = true;
    w.github.branches.set(BRANCH, OTHER_COMMIT);
    expect(await publish(w)).toMatchObject({ outcome: "blocked", reason: "base_not_on_branch" });
    expect(writeRequests(w.github)).toEqual([]);
  });

  it("refuses pins that changed since the attempt started", async () => {
    const w = await setup(
      {},
      {
        input: (input) => {
          input.recipe.toolchain.cli = "0.0.1";
          return input;
        },
      },
    );
    expect(await publish(w)).toMatchObject({ outcome: "blocked", reason: "pins_changed" });
    expect(writeRequests(w.github)).toEqual([]);
  });

  it("refuses a publish token from another installation", async () => {
    const w = await setup({ writeInstallationId: 9999 });
    expect(await publish(w)).toMatchObject({ outcome: "blocked", reason: "wrong_installation" });
    expect(writeRequests(w.github)).toEqual([]);
  });

  it("is blocked with GitHub's refusal when the installation has no write access", async () => {
    const w = await setup({ readOnly: true });
    const result = await publish(w);
    expect(result).toMatchObject({ outcome: "blocked", reason: "permissions_not_granted" });
    expect(result.detail).toContain("Resource not accessible by integration");
  });

  it("retries, writing nothing, when the lease is gone or GitHub cannot be read", async () => {
    const w = await setup();
    expect(await publish(w, { authority: async () => "lease_lost" })).toMatchObject({
      outcome: "retry",
      reason: "lease_lost",
    });
    const failPaths: RegExp[] = [];
    const down = await setup({ failPaths });
    failPaths.push(/^\/contents/);
    expect(await publish(down)).toMatchObject({ outcome: "retry", reason: "github_unavailable" });
    expect(writeRequests(w.github)).toEqual([]);
    expect(writeRequests(down.github)).toEqual([]);
  });

  it("retries when stopped, so the next claim reconciles", async () => {
    const stop = new AbortController();
    stop.abort("cancelled");
    expect(await publish(world, { signal: stop.signal })).toMatchObject({
      outcome: "retry",
      reason: "stopped",
    });
  });
});

describe("the GitHub writer", () => {
  const answer = (status: number, body: unknown) =>
    (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
  const writer = (fetchImpl: typeof fetch) =>
    new RepoWriter({ owner: OWNER, name: REPO }, WRITE_TOKEN, fetchImpl);

  it("reads GitHub's 422 for a second open pull request as one that exists", async () => {
    const created = await writer(
      answer(422, {
        message: "Validation Failed",
        errors: [
          {
            resource: "PullRequest",
            code: "custom",
            message: "A pull request already exists for acme:traceroot/repair/att_1.",
          },
        ],
      }),
    ).createPullRequest({ title: "t", head: BRANCH_NAME, base: BRANCH, body: "b" });
    expect(created).toBe("exists");
  });

  it("reads GitHub's 422 for a branch that exists as one that exists, and others as refusals", async () => {
    expect(
      await writer(answer(422, { message: "Reference already exists" })).createBranch(
        BRANCH_NAME,
        OTHER_COMMIT,
      ),
    ).toBe("exists");
    const refused = await writer(answer(422, { message: "Object does not exist" }))
      .createBranch(BRANCH_NAME, OTHER_COMMIT)
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(GithubWriteError);
    expect((refused as GithubWriteError).reason).toBe("branch_refused");
  });

  it("never follows a redirect with a write", async () => {
    const moved = await writer(answer(307, { message: "Temporary Redirect" }))
      .createBlob(Buffer.from("x"), "x")
      .catch((e: unknown) => e);
    expect((moved as GithubWriteError).reason).toBe("repository_moved");
  });

  it("reads a rate limit from its status and headers when the answer is not JSON", async () => {
    const page = (status: number, headers: Record<string, string> = {}) =>
      (async () =>
        new Response("<html>Too many requests</html>", {
          status,
          headers: { "content-type": "text/html", ...headers },
        })) as unknown as typeof fetch;
    for (const fetchImpl of [
      page(429),
      page(403, { "retry-after": "30" }),
      page(403, { "x-ratelimit-remaining": "0" }),
    ]) {
      const error = await writer(fetchImpl)
        .createBranch(BRANCH_NAME, OTHER_COMMIT)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GithubRateLimited);
    }
    // Without a rate-limit status or header, a page that is not JSON is an answer not understood.
    const other = await writer(page(403))
      .createBranch(BRANCH_NAME, OTHER_COMMIT)
      .catch((e: unknown) => e);
    expect(other).toBeInstanceOf(GithubUnavailable);
    expect(other).not.toBeInstanceOf(GithubRateLimited);
  });

  it("refuses a blob GitHub stored under another id", async () => {
    const wrong = await writer(answer(201, { sha: "f".repeat(40) }))
      .createBlob(Buffer.from("x"), "x")
      .catch((e: unknown) => e);
    expect((wrong as GithubWriteError).reason).toBe("blob_mismatch");
  });
});

describe("where the publish token can go", () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const sources = (dir: string): string[] =>
    readdirSync(join(SRC, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? entry.name === "__tests__"
          ? []
          : sources(join(dir, entry.name))
        : entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
          ? [join(dir, entry.name)]
          : [],
    );

  it("is asked for only by the token helper and the repair route's publisher wiring", () => {
    const naming = sources(".").filter((path) =>
      readFileSync(join(SRC, path), "utf8").includes('"repair_publish"'),
    );
    expect(naming.sort()).toEqual(["repair-route.ts", "repair/github-reader.ts"]);
  });

  /** Every module a source file loads at run time, following its relative imports. */
  const loaded = (entry: string): string[] => {
    const seen = new Set<string>();
    const visit = (path: string) => {
      if (seen.has(path)) return;
      seen.add(path);
      const text = readFileSync(join(SRC, path), "utf8");
      for (const m of text.matchAll(
        /^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"(\.{1,2}\/[^"]+)"/gm,
      )) {
        visit(join(dirname(path), m[1]).replace(/\.js$/, ".ts"));
      }
    };
    visit(entry);
    return [...seen];
  };
  /** The modules that create a sandbox or run a process: executors and the attempt runtime. */
  const STARTS_SANDBOX =
    /^(executors\/(?!interface\.ts$|repair-profile\.ts$)|repair\/(runtime|host-runner)\.ts$)/;

  it("is used by modules that load no sandbox code, directly or through what they import", () => {
    for (const path of ["repair/publish.ts", "repair/github-writer.ts", "repair/ci-status.ts"]) {
      const modules = loaded(path);
      expect(modules.filter((name) => STARTS_SANDBOX.test(name))).toEqual([]);
    }
    expect(loaded("repair/publish.ts")).toContain("repair/start-check.ts");
  });
});
