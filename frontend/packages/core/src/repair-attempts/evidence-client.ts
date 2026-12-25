/**
 * The host's client for repair evidence: writes and reads objects through the
 * backend's internal routes (`/api/v1/internal/repair-evidence/...`), which own the
 * object store, the storage keys and the receipts. Server-side only: it sends the
 * internal secret, so it never runs in a browser or inside a repair sandbox.
 *
 * A write sends the bytes; the backend stores them once, computes their digest and
 * records the receipt. A read returns the bytes only after the backend checked them
 * against the receipt, and this client checks the digest again before handing them
 * back.
 */
import { createHash } from "node:crypto";
import { INTERNAL_SECRET_HEADER, isUsableSecret } from "../lib/agent-service.ts";
import {
  REPAIR_EVIDENCE_KINDS,
  REPAIR_LIMITS,
  REPAIR_OUTPUT_EVIDENCE_KINDS,
  RepairEvidenceWriteResultSchema,
  type RepairEvidenceKind,
  type RepairEvidenceWriteResult,
} from "./contracts.ts";

export const REPAIR_EVIDENCE_PATH = "/api/v1/internal/repair-evidence";
const DEFAULT_TIMEOUT_MS = 60_000;
/** Ids as the backend accepts them in a storage key. */
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export interface RepairEvidenceClientOptions {
  /** Defaults to BACKEND_INTERNAL_URL (when set and not empty), then http://localhost:8000. */
  backendUrl?: string;
  /** Defaults to INTERNAL_API_SECRET. */
  secret?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** A refused or failed evidence call; `status` is the HTTP status, or 0 before any call. */
export class RepairEvidenceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "RepairEvidenceError";
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function evidenceUrl(
  options: RepairEvidenceClientOptions,
  projectId: string,
  attemptId: string,
  kind: RepairEvidenceKind,
): URL {
  if (!KEY_ID.test(projectId) || !KEY_ID.test(attemptId)) {
    throw new RepairEvidenceError(0, "project and attempt ids must be plain identifiers");
  }
  if (!(REPAIR_EVIDENCE_KINDS as readonly string[]).includes(kind)) {
    throw new RepairEvidenceError(0, `unknown evidence kind: ${String(kind)}`);
  }
  const base = options.backendUrl || process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
  return new URL(`${REPAIR_EVIDENCE_PATH}/${projectId}/${attemptId}/${kind}`, base);
}

async function call(
  url: URL,
  init: RequestInit,
  options: RepairEvidenceClientOptions,
): Promise<Response> {
  const secret = options.secret ?? process.env.INTERNAL_API_SECRET;
  if (!isUsableSecret(secret)) {
    throw new RepairEvidenceError(0, "INTERNAL_API_SECRET is not configured");
  }
  const signals = [AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)];
  if (options.signal) signals.push(options.signal);
  const response = await (options.fetch ?? fetch)(url, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), [INTERNAL_SECRET_HEADER]: secret },
    signal: AbortSignal.any(signals),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new RepairEvidenceError(
      response.status,
      `repair evidence ${init.method} answered ${response.status}: ${detail.slice(0, 300)}`,
    );
  }
  return response;
}

/**
 * Store one evidence object for an attempt. Writing the same bytes again is a no-op
 * (`created: false`); different bytes for a kind already stored are refused (409).
 * `exitCode` is the raw exit code of the process whose output this is, and is only
 * accepted for output kinds.
 */
export async function writeRepairEvidence(
  params: {
    projectId: string;
    attemptId: string;
    kind: RepairEvidenceKind;
    body: Uint8Array;
    exitCode?: number | null;
  },
  options: RepairEvidenceClientOptions = {},
): Promise<RepairEvidenceWriteResult> {
  const url = evidenceUrl(options, params.projectId, params.attemptId, params.kind);
  const exitCode = params.exitCode ?? null;
  if (exitCode !== null) {
    if (!(REPAIR_OUTPUT_EVIDENCE_KINDS as readonly string[]).includes(params.kind)) {
      throw new RepairEvidenceError(0, `${params.kind} carries no exit code`);
    }
    if (!Number.isInteger(exitCode) || exitCode < -2_147_483_648 || exitCode > 2_147_483_647) {
      throw new RepairEvidenceError(0, "exit code must be a 32-bit integer");
    }
    url.searchParams.set("exit_code", String(exitCode));
  }
  if (params.body.byteLength > REPAIR_LIMITS.evidenceBytes) {
    throw new RepairEvidenceError(0, "evidence object is too large");
  }
  const response = await call(
    url,
    {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: params.body as BodyInit,
    },
    options,
  );
  const result = RepairEvidenceWriteResultSchema.parse(await response.json());
  const expected = sha256Hex(params.body);
  if (result.sha256 !== expected || result.size_bytes !== params.body.byteLength) {
    throw new RepairEvidenceError(
      response.status,
      "the backend recorded a different digest than the bytes sent",
    );
  }
  return result;
}

/**
 * Read one evidence object. When `sha256` is given, the stored receipt must carry
 * that digest (409 otherwise). The bytes are hashed again here and must match.
 */
export async function readRepairEvidence(
  params: { projectId: string; attemptId: string; kind: RepairEvidenceKind; sha256?: string },
  options: RepairEvidenceClientOptions = {},
): Promise<{ bytes: Uint8Array; sha256: string }> {
  const url = evidenceUrl(options, params.projectId, params.attemptId, params.kind);
  if (params.sha256 !== undefined) {
    if (!SHA256.test(params.sha256)) {
      throw new RepairEvidenceError(0, "sha256 must be 64 lowercase hex characters");
    }
    url.searchParams.set("sha256", params.sha256);
  }
  const response = await call(url, { method: "GET" }, options);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actual = sha256Hex(bytes);
  const declared = response.headers.get("x-evidence-sha256");
  if (declared !== actual || (params.sha256 !== undefined && params.sha256 !== actual)) {
    throw new RepairEvidenceError(response.status, "evidence failed its integrity check");
  }
  return { bytes, sha256: actual };
}
