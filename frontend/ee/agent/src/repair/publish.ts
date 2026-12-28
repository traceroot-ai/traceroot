/**
 * Publishing an approved repair from the host: the approved candidate becomes a
 * tree on the pinned base, a commit whose only parent is that base, a new branch
 * owned by the attempt, and a pull request. Never a write to an existing branch,
 * never a force update, never a merge.
 *
 * Before writing, the publisher checks again that the stored approval binds the
 * attempt's verified result, that the member who approved can still approve,
 * and that the base commit still checks out to the attempt's pins. When any of
 * these fails, when the rollout is off, or when the worker asks only to
 * reconcile, nothing new is written: the publisher reads what GitHub already
 * holds for the steps recorded so far, records it, and stops.
 *
 * Each step's result is recorded on the attempt (fenced by the lease) before the
 * next step starts, and every write is reconciled: a lost answer is retried
 * (blobs and trees are content-addressed, a branch or pull request that exists
 * is read and compared), so a write that may have happened is never reported as
 * not performed. A rate limit is not a refusal: the write did not happen, and the
 * next claim sends it again. The tree is read back and must hold the base's
 * entries with the candidate's files, byte for byte. GitHub opens a pull request
 * on its branch's head as it is at that moment, so the branch is read again
 * right before, and a branch someone moved gets no pull request. When someone
 * moves it in the moment between, GitHub opens TraceRoot's pull request on their
 * commit: that pull request is recorded, then closed with its text replaced, so it
 * never says TraceRoot verified a change it did not. Closing it is the one write
 * made in reconcile mode too.
 *
 * Only this module holds the publish token, and it starts no sandbox.
 */
import { createHash } from "node:crypto";
import {
  approvalBindsCurrent,
  checkMatchesInput,
  parseCandidateManifest,
  parseStoredRepairApproval,
  parseStoredRepairPublication,
  REPAIR_PUBLICATION_STEPS,
  repairApprovalBinding,
  repairAttemptStatusPath,
  repairPublicationBranch,
  RepairEvidenceError,
  RepairPublicationSchema,
  tsconfigExtendsChain,
  verifiedCandidate,
  type CandidateRules,
  type RepairAttemptInputV1,
  type RepairPublication,
  type RepairPublishMode,
  type RepairVerifiedCandidate,
} from "@traceroot/core/repair-attempts";
import { RepairBlocked } from "./blocked.js";
import { gitBlobOid, RepoReader, type InstallationTokenSource } from "./github-reader.js";
import {
  GithubRateLimited,
  GithubUnavailable,
  RepoWriter,
  type PullRequestRef,
  type RawTreeEntry,
} from "./github-writer.js";
import { RECIPE_CONFIG_PATH } from "./recipe.js";
import type { EvidenceStore } from "./reproduce.js";
import { checkRepairStart, type StartCheckDeps } from "./start-check.js";

type PublicationStep = (typeof REPAIR_PUBLICATION_STEPS)[number];

/** The stored attempt, as the route read it under the caller's lease. */
export interface PublishAttempt {
  projectId: string;
  attemptId: string;
  state: string;
  inputSha256: string;
  inputVersion: number;
  /** The stored input as read, and as parsed (the route refuses an unsupported one). */
  storedInput: unknown;
  input: RepairAttemptInputV1;
  approval: unknown;
  publication: unknown;
  receipts: ReadonlyArray<{
    kind: string;
    sha256: string;
    sizeBytes: number;
    exitCode: number | null;
    expiredAt: Date | null;
  }>;
  evidenceExpired: boolean;
}

export interface PublishDeps {
  /** The start check's reads, with the read-only repair token. */
  check: StartCheckDeps;
  /** The publish token (`access=repair_publish`): the one write credential, host only. */
  writeTokens: InstallationTokenSource;
  fetch: typeof fetch;
  apiBaseUrl?: string;
  evidence: Pick<EvidenceStore, "read">;
  /** Whether the member who approved can still approve in the attempt's project. */
  approverHasAccess: (userId: string) => Promise<boolean>;
  /** Store the publication so far, fenced by the lease; false once the lease is gone. */
  record: (publication: RepairPublication) => Promise<boolean>;
  /** The web app's public origin, for the pull request's links. */
  publicUrl: string;
  now?: () => Date;
}

export interface PublishOptions {
  mode: RepairPublishMode;
  /** Why nothing new may be written, when the caller already knows (rollout off, too old). */
  reconcileReason?: { reason: string; detail: string };
  deadlineMs: number;
  signal?: AbortSignal;
  /** The stored attempt, read again: null while the caller's lease holds, else why not. */
  authority: () => Promise<string | null>;
}

export interface PublishResult {
  outcome: "published" | "blocked" | "retry";
  reason: string | null;
  detail: string;
  /** What exists on GitHub for this attempt, as recorded; null when nothing was. */
  publication: RepairPublication | null;
}

/** The outcome is not known yet; the next claim reconciles it. */
class PublishRetry extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

function block(reason: string, detail: string): never {
  throw new RepairBlocked(reason, detail);
}

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The biggest base file read to resolve the root tsconfig's `extends` chain. */
const MAX_TSCONFIG_BYTES = 1024 * 1024;
/** A candidate file is at most 512 KiB; a base file it changes is read up to this. */
const MAX_BASE_FILE_BYTES = 64 * 1024 * 1024;

export async function publishRepairAttempt(
  attempt: PublishAttempt,
  deps: PublishDeps,
  options: PublishOptions,
): Promise<PublishResult> {
  const deadline = AbortSignal.timeout(options.deadlineMs);
  const stop = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const now = deps.now ?? (() => new Date());
  const branch = repairPublicationBranch(attempt.attemptId);
  const stored = parseStoredRepairPublication(attempt.publication);
  let publication: RepairPublication = stored ?? {
    version: 1,
    branch,
    treeSha: null,
    commitSha: null,
    ref: null,
    pullRequest: null,
    reconciled: [],
    updatedAt: now().toISOString(),
  };
  const reconciled = new Set<PublicationStep>(publication.reconciled);
  const result = (
    outcome: PublishResult["outcome"],
    reason: string | null,
    detail: string,
  ): PublishResult => ({
    outcome,
    reason,
    detail,
    publication: publication.treeSha === null && stored === null ? null : publication,
  });

  try {
    return await run();
  } catch (error) {
    if (stop.aborted) {
      return result(
        "retry",
        options.signal?.aborted ? "stopped" : "deadline",
        "The publication stopped before it finished; the next claim reconciles what was written",
      );
    }
    if (error instanceof PublishRetry) return result("retry", error.reason, error.message);
    if (error instanceof GithubUnavailable) {
      return result("retry", "github_unavailable", error.message);
    }
    if (error instanceof RepairBlocked) {
      // A read the start check or reader could not finish is GitHub being unavailable.
      if (error.reason === "github_unavailable") {
        return result("retry", "github_unavailable", error.message);
      }
      return result("blocked", error.reason, error.message);
    }
    throw error;
  }

  async function authority(): Promise<void> {
    const lost = await options.authority();
    if (lost) throw new PublishRetry(lost, "The caller no longer holds this attempt's lease");
  }

  async function save(): Promise<void> {
    publication = RepairPublicationSchema.parse({
      ...publication,
      reconciled: REPAIR_PUBLICATION_STEPS.filter((s) => reconciled.has(s)),
      updatedAt: now().toISOString(),
    });
    if (!(await deps.record(publication))) {
      throw new PublishRetry("lease_lost", "The publication could not be recorded under the lease");
    }
  }

  /** Whether a write may have happened although its answer did not arrive. */
  function answerLost(error: unknown): boolean {
    return (
      error instanceof GithubUnavailable && !(error instanceof GithubRateLimited) && !stop.aborted
    );
  }

  /** Run a write; when its answer is lost, run it once more and mark the step reconciled. */
  async function reconcilingWrite<T>(step: PublicationStep | null, write: () => Promise<T>) {
    try {
      return await write();
    } catch (error) {
      if (!answerLost(error)) throw error;
      if (step) reconciled.add(step);
      return write();
    }
  }

  async function run(): Promise<PublishResult> {
    const { input } = attempt;
    const { repository } = input;
    if (publication.branch !== branch) {
      block("publication_unreadable", "The stored publication names another branch");
    }
    await authority();
    if (publication.pullRequest) {
      return result("published", null, "The pull request is already recorded");
    }

    // 1. Writing needs the approval, the approver's access and the pins as they are now.
    let halt =
      options.mode === "reconcile"
        ? (options.reconcileReason ?? {
            reason: "publication_expired",
            detail: "The publication ran too long; only what exists is recorded",
          })
        : null;
    const binding = repairApprovalBinding(
      {
        id: attempt.attemptId,
        state: attempt.state,
        inputSha256: attempt.inputSha256,
        input: attempt.storedInput,
        inputVersion: attempt.inputVersion,
      },
      attempt.receipts,
      attempt.evidenceExpired,
    );
    const approval = parseStoredRepairApproval(attempt.approval);
    if (!halt && (!approval || !binding || !approvalBindsCurrent(attempt.approval, binding))) {
      halt = {
        reason: "approval_stale",
        detail: "The approval no longer binds the attempt's verified result",
      };
    }
    if (!halt && !(await deps.approverHasAccess(approval!.actorUserId))) {
      halt = {
        reason: "approval_revoked",
        detail: "The member who approved this repair can no longer approve it in this project",
      };
    }
    if (!halt) {
      const check = await checkRepairStart(
        {
          repository: {
            owner: repository.owner,
            name: repository.name,
            baseRef: repository.baseRef,
          },
          baseSha: repository.baseSha,
          expect: {
            installationId: repository.installationId,
            repositoryId: repository.repositoryId,
          },
        },
        { ...deps.check, signal: stop },
      );
      if (check.status === "blocked") {
        if (check.reason === "github_unavailable") throw new GithubUnavailable(check.detail);
        halt = { reason: check.reason, detail: check.detail };
      } else if (!checkMatchesInput(check, input)) {
        halt = {
          reason: "pins_changed",
          detail:
            "The base commit no longer checks out to the attempt's pins; the host's allowlist, toolchain or sandbox image changed",
        };
      }
    }

    // 2. The publish token, for this repository through the attempt's installation only.
    const token = await deps.writeTokens(
      { owner: repository.owner, name: repository.name, id: repository.repositoryId },
      stop,
    );
    if (token.installationId !== repository.installationId) {
      block(
        "wrong_installation",
        "The repository is now reached through a different GitHub App installation",
      );
    }
    const reader = new RepoReader(
      { owner: repository.owner, name: repository.name },
      token.token,
      deps.fetch,
      deps.apiBaseUrl,
      stop,
    );
    if ((await reader.repositoryId()) !== repository.repositoryId) {
      block("repository_changed", "The repository's name now belongs to another repository");
    }
    const writer = new RepoWriter(
      { owner: repository.owner, name: repository.name },
      token.token,
      deps.fetch,
      deps.apiBaseUrl,
      stop,
    );
    if (branch === repository.baseRef) {
      block("branch_is_base", "The attempt's branch is the base branch");
    }
    // A pull request GitHub opened on someone else's commit is recorded; its close may not have finished.
    if (publication.mismatchedPullRequest)
      await withdraw(writer, publication.mismatchedPullRequest);

    // 3. The tree and the commit.
    const existing = publication.ref ? null : await writer.branch(branch);
    if (publication.commitSha === null) {
      if (existing !== null) {
        block("branch_mismatch", `Branch ${branch} exists already and is not this attempt's`);
      }
      if (halt) return result("blocked", halt.reason, halt.detail);
      const candidate = verifiedCandidate(
        {
          id: attempt.attemptId,
          state: attempt.state,
          inputSha256: attempt.inputSha256,
          baseSha: repository.baseSha,
        },
        attempt.receipts,
        attempt.evidenceExpired,
      )!;
      await writeCommit(reader, writer, candidate);
    }
    const commitSha = publication.commitSha!;

    // 4. The branch, new and owned by the attempt.
    if (publication.ref === null) {
      if (existing === commitSha) {
        reconciled.add("ref");
      } else if (existing !== null) {
        block("branch_mismatch", `Branch ${branch} exists already on another commit`);
      } else if (halt) {
        return result("blocked", halt.reason, halt.detail);
      } else {
        await authority();
        const outcome = await reconcilingWrite("ref", () => writer.createBranch(branch, commitSha));
        if (outcome === "exists") {
          if ((await writer.branch(branch)) !== commitSha) {
            block("branch_mismatch", `Branch ${branch} exists already on another commit`);
          }
          reconciled.add("ref");
        }
      }
      publication = { ...publication, ref: { name: `refs/heads/${branch}`, sha: commitSha } };
      await save();
    }

    // 5. The pull request: from the branch into the base (one into another base is not ours).
    const findPullRequest = async (): Promise<PullRequestRef | null> => {
      const intoBase = (await writer.pullRequestsFor(branch)).filter(
        (pr) =>
          pr.headRef === branch &&
          pr.headRepositoryId === repository.repositoryId &&
          pr.baseRef === repository.baseRef,
      );
      if (intoBase.length === 0) return null;
      const ours = intoBase.find((pr) => pr.headSha === commitSha);
      if (!ours) {
        // TraceRoot's own text on another head claims a verification it does not have.
        const own = intoBase.find((pr) => isOwnPublicationText(pr.body, attempt.attemptId));
        if (own) await withdraw(writer, { ...own, closed: false });
        block(
          "pull_request_mismatch",
          `A pull request from ${branch} into ${repository.baseRef} exists that is not on the approved commit`,
        );
      }
      return ours;
    };
    let pullRequest = await findPullRequest();
    if (pullRequest) {
      reconciled.add("pull_request");
    } else if (halt) {
      return result("blocked", halt.reason, halt.detail);
    } else {
      await authority();
      const text = publicationText(attempt, deps.publicUrl, binding!);
      // GitHub opens a pull request on the branch's head as it is then: read it right before.
      const branchStillOurs = async () => {
        if ((await writer.branch(branch)) !== commitSha) {
          block("branch_mismatch", `Branch ${branch} no longer points at the approved commit`);
        }
      };
      const open = () =>
        writer.createPullRequest({
          title: text.title,
          head: branch,
          base: repository.baseRef,
          body: text.body,
        });
      await branchStillOurs();
      let created = await open().catch((error: unknown) => {
        if (answerLost(error)) return "lost" as const;
        throw error;
      });
      if (created === "lost") {
        reconciled.add("pull_request");
        pullRequest = await findPullRequest();
        if (!pullRequest) {
          await branchStillOurs();
          created = await open();
        }
      }
      if (created === "exists") {
        pullRequest = await findPullRequest();
        if (!pullRequest) {
          // GitHub's list can lag behind a create; the next claim reads it again.
          throw new PublishRetry(
            "pull_request_unlisted",
            "GitHub says a pull request exists for the branch but does not list it yet",
          );
        }
        reconciled.add("pull_request");
      } else if (typeof created === "object") {
        if (
          created.headSha !== commitSha ||
          created.headRef !== branch ||
          created.baseRef !== repository.baseRef
        ) {
          await withdraw(writer, { ...created, closed: false });
        }
        pullRequest = created;
      }
    }
    publication = {
      ...publication,
      pullRequest: {
        number: pullRequest!.number,
        url: pullRequest!.url,
        headSha: commitSha,
        baseRef: repository.baseRef,
      },
    };
    await save();
    return result("published", null, `Pull request #${pullRequest!.number} is open for review`);
  }

  /**
   * A pull request TraceRoot opened that GitHub put on another head or base:
   * recorded first, then closed with text that claims no verification, then
   * recorded as closed. Closing is safe to send again. Always blocks.
   */
  async function withdraw(
    writer: RepoWriter,
    pr: { number: number; url: string; headSha: string; baseRef: string; closed: boolean },
  ): Promise<never> {
    const mismatched = {
      number: pr.number,
      url: pr.url,
      headSha: pr.headSha,
      baseRef: pr.baseRef,
      closed: pr.closed,
    };
    if (!mismatched.closed) {
      publication = { ...publication, mismatchedPullRequest: mismatched };
      await save();
      await authority();
      const text = withdrawnPublicationText(attempt, deps.publicUrl, mismatched.headSha);
      await reconcilingWrite(null, () => writer.closePullRequest(mismatched.number, text));
      publication = { ...publication, mismatchedPullRequest: { ...mismatched, closed: true } };
      await save();
    }
    block(
      "pull_request_mismatch",
      `GitHub opened pull request #${mismatched.number} from ${branch} on ${mismatched.headSha.slice(0, 7)}, not the approved commit; it was closed, and its text no longer says TraceRoot verified it`,
    );
  }

  /**
   * The approved candidate as a tree on the base and a commit on the base, each
   * read back before it is recorded.
   */
  async function writeCommit(
    reader: RepoReader,
    writer: RepoWriter,
    candidate: RepairVerifiedCandidate,
  ): Promise<void> {
    const { input } = attempt;
    const baseSha = input.repository.baseSha;

    let manifestBytes: Uint8Array;
    try {
      manifestBytes = await deps.evidence.read({
        kind: "candidate_manifest",
        sha256: candidate.manifest.sha256,
        signal: stop,
      });
    } catch (error) {
      if (error instanceof RepairEvidenceError && (error.status === 404 || error.status === 409)) {
        block("evidence_missing", "The approved candidate is not retained with its digest");
      }
      throw new PublishRetry(
        "evidence_unavailable",
        `Repair evidence storage failed: ${(error as Error).message}`,
      );
    }

    const base = await writer.tree(baseSha);
    const baseEntries = new Map(base.entries.map((e) => [e.path, e]));
    const rules = await candidateRules(reader, input, baseEntries);
    const parsed = parseCandidateManifest(manifestBytes, {
      baseSha,
      inputSha256: attempt.inputSha256,
      rules,
    });
    if (!parsed.ok) {
      const first = parsed.problems[0];
      block(
        "candidate_rules",
        `The candidate breaks the change rules: ${first.path ?? ""} ${first.detail}`.trim(),
      );
    }

    // What the new tree must hold: every non-tree entry of the base, with the candidate applied.
    const expected = new Map<string, RawTreeEntry>();
    for (const entry of base.entries) if (entry.type !== "tree") expected.set(entry.path, entry);
    const changes: Array<{ path: string; sha: string | null }> = [];
    const written: Array<{ path: string; bytes: Uint8Array; sha: string }> = [];
    for (const file of parsed.manifest.files) {
      const entry = baseEntries.get(file.path);
      if (file.change === "added") {
        const parts = file.path.split("/");
        const blockedByParent = parts.slice(0, -1).some((_, i) => {
          const parent = baseEntries.get(parts.slice(0, i + 1).join("/"));
          return parent !== undefined && parent.type !== "tree";
        });
        if (entry || blockedByParent) {
          block("candidate_base_mismatch", `${file.path} already exists at the base`);
        }
      } else {
        if (!entry || entry.type !== "blob" || entry.mode !== "100644") {
          block(
            "candidate_base_mismatch",
            `${file.path} at the base is not the file the candidate changed`,
          );
        }
        const bytes = await reader.blob(entry.sha, MAX_BASE_FILE_BYTES, file.path);
        if (sha256Hex(bytes) !== file.baseSha256) {
          block(
            "candidate_base_mismatch",
            `${file.path} at the base is not the file the candidate changed`,
          );
        }
      }
      const content = parsed.files.get(file.path) ?? null;
      if (content === null) {
        expected.delete(file.path);
        changes.push({ path: file.path, sha: null });
      } else {
        const sha = gitBlobOid(content);
        expected.set(file.path, { path: file.path, mode: "100644", type: "blob", sha });
        changes.push({ path: file.path, sha });
        written.push({ path: file.path, bytes: content, sha });
      }
    }

    await authority();
    for (const file of written) {
      await reconcilingWrite(null, () => writer.createBlob(file.bytes, file.path));
    }
    let treeSha = publication.treeSha;
    if (treeSha === null) {
      await authority();
      treeSha = await reconcilingWrite("tree", () => writer.createTree(base.sha, changes));
    }

    // The tree read back: exactly the expected entries, and each written file byte for byte.
    const tree = await writer.tree(treeSha);
    const actual = tree.entries.filter((e) => e.type !== "tree");
    const same =
      actual.length === expected.size &&
      actual.every((e) => {
        const want = expected.get(e.path);
        return (
          want !== undefined && want.mode === e.mode && want.type === e.type && want.sha === e.sha
        );
      });
    if (!same) block("tree_mismatch", "The tree GitHub holds is not the base with the candidate");
    for (const file of written) {
      const bytes = await reader.blob(file.sha, MAX_BASE_FILE_BYTES, file.path);
      if (!Buffer.from(bytes).equals(Buffer.from(file.bytes))) {
        block("tree_mismatch", `${file.path} in the tree is not the candidate's bytes`);
      }
    }
    if (publication.treeSha === null) {
      publication = { ...publication, treeSha };
      await save();
    }

    await authority();
    const text = publicationText(attempt, deps.publicUrl, {
      seal: candidate.seal,
      manifestSha256: candidate.manifest.sha256,
    });
    const commitSha = await reconcilingWrite("commit", () =>
      writer.createCommit(text.commitMessage, treeSha, [baseSha]),
    );
    const commit = await writer.commit(commitSha);
    if (
      !commit ||
      commit.tree !== treeSha ||
      commit.parents.length !== 1 ||
      commit.parents[0] !== baseSha
    ) {
      block("commit_mismatch", "The commit GitHub holds is not the tree on the pinned base");
    }
    publication = { ...publication, commitSha };
    await save();
  }
}

/**
 * The rules a candidate is judged against at the base, as verification judged it:
 * the pinned source roots, and the recipe's files and the root tsconfig's
 * `extends` chain as protected paths. The chain's files are read from the base
 * tree as the chain asks for them.
 */
async function candidateRules(
  reader: RepoReader,
  input: RepairAttemptInputV1,
  baseEntries: ReadonlyMap<string, RawTreeEntry>,
): Promise<CandidateRules> {
  const files = new Map<string, Uint8Array | undefined>();
  let chain: string[] = [];
  for (let round = 0; round < 64; round += 1) {
    const missing: string[] = [];
    chain = tsconfigExtendsChain((path) => {
      if (files.has(path)) return files.get(path);
      missing.push(path);
      return undefined;
    });
    if (missing.length === 0) break;
    for (const path of missing) {
      const entry = baseEntries.get(path);
      files.set(
        path,
        entry?.type === "blob" && entry.mode !== "120000"
          ? await reader.blob(entry.sha, MAX_TSCONFIG_BYTES, path)
          : undefined,
      );
    }
  }
  const { recipe, reviewedBaseline } = input;
  return {
    sourceRoots: [...recipe.sourceRoots],
    protectedPaths: new Set([
      RECIPE_CONFIG_PATH,
      recipe.configPath,
      recipe.entry,
      recipe.harness.path,
      recipe.healthyDataset.path,
      reviewedBaseline.runPath,
      reviewedBaseline.casesPath,
      recipe.workflow.path,
      ...chain,
    ]),
  };
}

/** Backticks would end a code span in the pull request's text. */
const code = (value: string) => `\`${value.replace(/`/g, "'")}\``;

/** The pull request body's row that links the attempt; only TraceRoot's own text has it. */
const attemptRow = (attemptId: string) => `| Repair attempt | [${code(attemptId)}](`;

/** Whether a pull request's body is the text TraceRoot wrote for this attempt. */
function isOwnPublicationText(body: string | null, attemptId: string): boolean {
  return body !== null && body.includes(attemptRow(attemptId));
}

/**
 * The body a mismatched pull request is closed with: what happened and the
 * attempt's link, with no claim that anything was verified.
 */
export function withdrawnPublicationText(
  attempt: Pick<PublishAttempt, "projectId" | "attemptId">,
  publicUrl: string,
  headSha: string,
): string {
  const attemptUrl = `${publicUrl.replace(/\/+$/, "")}${repairAttemptStatusPath(
    attempt.projectId,
    attempt.attemptId,
  )}`;
  return [
    `TraceRoot closed this pull request. GitHub opened it on ${code(headSha)}, a commit someone pushed to the branch as the pull request was being opened. That commit was never checked or approved through TraceRoot, so nothing here carries a TraceRoot result.`,
    "",
    `The repair attempt is blocked: [${code(attempt.attemptId)}](${attemptUrl}).`,
  ].join("\n");
}

/**
 * The commit message, pull request title and body: ids, digests and links only,
 * never text a model or a trace wrote.
 */
export function publicationText(
  attempt: Pick<PublishAttempt, "projectId" | "attemptId" | "input" | "receipts">,
  publicUrl: string,
  proof: { seal: string; manifestSha256: string },
): { title: string; body: string; commitMessage: string } {
  const { input, projectId, attemptId } = attempt;
  const origin = publicUrl.replace(/\/+$/, "");
  const attemptUrl = `${origin}${repairAttemptStatusPath(projectId, attemptId)}`;
  const traceUrl = `${origin}/projects/${projectId}/traces?traceId=${encodeURIComponent(
    input.source.traceId,
  )}`;
  const caseId = input.originalAssertion.caseId;
  const title = `Repair failing case ${caseId}`;
  const commitMessage = [
    title,
    "",
    `Verified by TraceRoot repair attempt ${attemptId} and approved by a project member.`,
    "",
    `Base: ${input.repository.baseSha}`,
    `Candidate manifest: sha256:${proof.manifestSha256}`,
    `Verification seal: ${proof.seal}`,
  ].join("\n");
  const evidence = attempt.receipts
    .filter((r) => r.expiredAt === null)
    .map((r) => `| ${code(r.kind)} | ${code(r.sha256)} | ${r.sizeBytes} |`)
    .sort();
  const body = [
    "TraceRoot verified this change against the failing case and the healthy gate, and a member of the project approved it. Nothing merges on its own: review it like any other pull request.",
    "",
    "| | |",
    "|---|---|",
    `${attemptRow(attemptId)}${attemptUrl}) |`,
    `| Source trace | [${code(input.source.traceId)}](${traceUrl}) |`,
    `| Failing case | ${code(caseId)} |`,
    `| Base | ${code(input.repository.baseRef)} at ${code(input.repository.baseSha)} |`,
    `| Candidate manifest | ${code(`sha256:${proof.manifestSha256}`)} |`,
    `| Verification seal | ${code(proof.seal)} |`,
    "",
    "### Retained evidence",
    "",
    "| Evidence | SHA-256 | Bytes |",
    "|---|---|---|",
    ...evidence,
    "",
    `The required check runs the healthy gate (${code(input.recipe.workflow.path)}, job ${code(
      input.recipe.workflow.jobName,
    )}) on this branch. It does not run the failing case; the verification above did.`,
  ].join("\n");
  return { title, body, commitMessage };
}
