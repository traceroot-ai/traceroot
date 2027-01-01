/**
 * The server-owned profile a repair attempt's sandbox is created from.
 *
 * Chat sessions get a general-purpose box (`ubuntu:24.04`, tools installed at
 * runtime, network open, owned by the session registry). A repair attempt gets
 * a fixed Node image pinned by digest, no runtime installs, no credentials and
 * ownership tied to the attempt, so its results can be compared with the
 * customer's CI. Nothing here comes from a client: the profile is built on the
 * host from the attempt's pinned inputs and the deployment's configuration.
 */
import { createHash } from "node:crypto";

/** The image every repair sandbox runs, pinned by digest. Changing it is a recipe-version change. */
export const REPAIR_NODE_IMAGE =
  "node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f";
/** The exact Node version baked into {@link REPAIR_NODE_IMAGE}; preflight requires it. */
export const REPAIR_NODE_VERSION = "24.23.0";

/** Marks a sandbox as a repair sandbox. Never set on chat-session sandboxes. */
export const REPAIR_LABEL = "traceroot.repair";
/** The repair attempt a sandbox belongs to; the repair reclaimer looks its lease up by this. */
export const REPAIR_ATTEMPT_LABEL = "traceroot.repair.attempt";
/** What the sandbox is for within the attempt. */
export const REPAIR_KIND_LABEL = "traceroot.repair.kind";
/** The agent instance that created the sandbox; informational, never used to spare it. */
export const REPAIR_OWNER_LABEL = "traceroot.repair.owner";
/**
 * The deployment whose attempt store owns the sandbox. A Docker host or a
 * Daytona organisation can be shared by several deployments; each one's
 * reclaimer lists and destroys only sandboxes carrying its own value.
 */
export const REPAIR_DEPLOYMENT_LABEL = "traceroot.repair.deployment";

const DEPLOYMENT_ID = /^[A-Za-z0-9_.-]{1,63}$/;

/**
 * This deployment's id for repair sandbox labels: `REPAIR_DEPLOYMENT_ID` when
 * set, otherwise derived from the database the attempt leases live in (its
 * host, port and name, never its credentials), so two deployments with their
 * own databases never share one. Throws {@link RepairUnsupportedError} when
 * neither is usable: then no repair sandbox is created or reclaimed.
 */
export function repairDeploymentId(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.REPAIR_DEPLOYMENT_ID?.trim();
  if (explicit) {
    if (!DEPLOYMENT_ID.test(explicit)) {
      throw new RepairUnsupportedError(
        "REPAIR_DEPLOYMENT_ID must be 1-63 letters, digits, '.', '_' or '-'",
      );
    }
    return explicit;
  }
  let database: URL | null = null;
  try {
    database = env.DATABASE_URL ? new URL(env.DATABASE_URL) : null;
  } catch {
    database = null;
  }
  if (!database?.hostname) {
    throw new RepairUnsupportedError(
      "Repair sandboxes need REPAIR_DEPLOYMENT_ID or a DATABASE_URL to tell this deployment's sandboxes apart",
    );
  }
  const identity = `${database.hostname.toLowerCase()}:${database.port}${database.pathname}`;
  return `db-${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`;
}

/**
 * Docker name prefix for repair containers. It must not contain the chat
 * sandboxes' `traceroot-sandbox-`: the ordinary reclaimer lists containers with
 * `docker ps --filter name=traceroot-sandbox-`, which matches a substring, and
 * removes every one this process does not own. A repair container's lifetime
 * follows its attempt's lease instead.
 */
export const REPAIR_CONTAINER_PREFIX = "traceroot-repair-";

export const REPAIR_SANDBOX_KINDS = ["reproduction", "candidate", "verification"] as const;
export type RepairSandboxKind = (typeof REPAIR_SANDBOX_KINDS)[number];

/** Providers the repair recipe has been built for. Anything else fails closed. */
export const REPAIR_PROVIDERS = ["docker", "daytona"] as const;
export type RepairProvider = (typeof REPAIR_PROVIDERS)[number];

export interface RepairSandboxProfile {
  attemptId: string;
  kind: RepairSandboxKind;
  /** `name[:tag]@sha256:<64 hex>`. A tag alone (or `latest`) is refused. */
  image: string;
  /** Exact `major.minor.patch` the image must report from `node --version`. */
  nodeVersion: string;
  /** The npm major the image must carry; `npm ci` never self-upgrades. */
  npmMajor: number;
  /** The attempt's controller deadline. Daytona's auto-stop is set above it. */
  deadlineMs: number;
  /**
   * Docker only (tests and E2E). `open` is Docker's default bridge network;
   * `none` cuts all networking. Daytona takes no network parameters here: what
   * it enforces depends on the organisation tier, recorded in `networkTier`.
   */
  network: "open" | "none";
  /** The deployment's sandbox organisation tier as configured, or `unknown`. Recorded, not enforced. */
  networkTier: string;
  /** Agent instance id, recorded as a label. */
  ownerId?: string;
  /** This deployment's id ({@link repairDeploymentId}), recorded as a label. */
  deploymentId: string;
  limits?: { memoryMb?: number; cpus?: number; pids?: number };
}

/** A repair profile asked for something the deployment cannot honour. Never falls back. */
export class RepairUnsupportedError extends Error {
  readonly outcome = "unsupported" as const;
  constructor(message: string) {
    super(message);
    this.name = "RepairUnsupportedError";
  }
}

const DIGEST_PINNED_IMAGE = /^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const ATTEMPT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Throws {@link RepairUnsupportedError} unless `profile` is complete and pinned. */
export function validateRepairProfile(profile: RepairSandboxProfile): RepairSandboxProfile {
  if (!ATTEMPT_ID.test(profile.attemptId)) {
    throw new RepairUnsupportedError("Repair attempt id must be 1-64 letters, digits, '_' or '-'");
  }
  if (!REPAIR_SANDBOX_KINDS.includes(profile.kind)) {
    throw new RepairUnsupportedError(`Unknown repair sandbox kind: ${String(profile.kind)}`);
  }
  if (!DIGEST_PINNED_IMAGE.test(profile.image)) {
    throw new RepairUnsupportedError(
      "Repair sandbox image must be pinned by digest (name@sha256:<64 hex>)",
    );
  }
  if (!EXACT_VERSION.test(profile.nodeVersion)) {
    throw new RepairUnsupportedError("Repair Node version must be an exact major.minor.patch");
  }
  if (!Number.isInteger(profile.npmMajor) || profile.npmMajor < 1) {
    throw new RepairUnsupportedError("Repair npm major must be a positive integer");
  }
  if (!Number.isFinite(profile.deadlineMs) || profile.deadlineMs <= 0) {
    throw new RepairUnsupportedError("Repair deadline must be a positive number of milliseconds");
  }
  if (profile.network !== "open" && profile.network !== "none") {
    throw new RepairUnsupportedError(`Unknown repair network mode: ${String(profile.network)}`);
  }
  if (!DEPLOYMENT_ID.test(profile.deploymentId)) {
    throw new RepairUnsupportedError(
      "Repair deployment id must be 1-63 letters, digits, '.', '_' or '-'",
    );
  }
  return profile;
}

/** The provider for a repair profile, or {@link RepairUnsupportedError}. */
export function repairProvider(provider: string): RepairProvider {
  if ((REPAIR_PROVIDERS as readonly string[]).includes(provider)) {
    return provider as RepairProvider;
  }
  throw new RepairUnsupportedError(
    `Sandbox provider "${provider}" is not supported for repair attempts (supported: ${REPAIR_PROVIDERS.join(", ")})`,
  );
}

/** Labels every repair sandbox carries, on both providers. */
export function repairLabels(profile: RepairSandboxProfile): Record<string, string> {
  return {
    [REPAIR_LABEL]: "1",
    [REPAIR_ATTEMPT_LABEL]: profile.attemptId,
    [REPAIR_KIND_LABEL]: profile.kind,
    [REPAIR_OWNER_LABEL]: profile.ownerId ?? "unknown",
    [REPAIR_DEPLOYMENT_LABEL]: profile.deploymentId,
  };
}

/** Daytona auto-stop, in whole minutes, strictly above the attempt deadline. */
export function repairAutoStopMinutes(deadlineMs: number): number {
  return Math.ceil(deadlineMs / 60_000) + 5;
}
