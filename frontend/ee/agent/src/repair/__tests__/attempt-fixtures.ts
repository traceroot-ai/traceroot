/**
 * Shared setup for tests that run an attempt step end to end on the host: the
 * fixture repository with the host's Node and npm standing in for the sandbox
 * image's, an offline `npm ci` whose cache is seeded with exactly the
 * lockfile's tarballs from the host's npm cache, and an in-memory evidence
 * store with the backend's write-once rule.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  RepairEvidenceError,
  type RepairEvidenceKind,
  type RepairOriginalCase,
} from "@traceroot/core/repair-attempts";
import type { ExecOptions, ExecResult } from "../../executors/interface.js";
import type { EvidenceStore } from "../reproduce.js";
import { fixtureRepo, fixtureText, ORIGINAL_CASE_FILE } from "./fake-github.js";
import { LocalTestExecutor } from "./local-executor.js";
import { hostNpmMajor, TOOLCHAIN } from "./runtime-fixtures.js";

export const HOST_NODE = process.versions.node;
export const REQUIRED = process.env.REPAIR_TOOLCHAIN_TESTS === "1";
export const toolchainInstalled = existsSync(
  join(TOOLCHAIN, "node_modules/traceroot-cli/bin/traceroot.mjs"),
);
export const SECRETS: Record<string, string> = {
  GITHUB_TOKEN: "ghp_session_token_from_chat_0000",
  TRACEROOT_API_KEY: "tr-live-key-0000",
  OPENAI_API_KEY: "sk-provider-0000",
  ANTHROPIC_API_KEY: "sk-ant-0000",
  INTERNAL_API_SECRET: "internal-secret-0000",
  DAYTONA_API_KEY: "dtn-0000",
};

/** Integrity → tarball file in an npm cache. */
export function cachedTarball(cache: string, integrity: string): string {
  const [algo, b64] = integrity.split(/\s+/)[0].split("-");
  const hex = Buffer.from(b64, "base64").toString("hex");
  return join(
    cache,
    "_cacache",
    "content-v2",
    algo,
    hex.slice(0, 2),
    hex.slice(2, 4),
    hex.slice(4),
  );
}

export const HOST_CACHE = (() => {
  try {
    return execFileSync("npm", ["config", "get", "cache"]).toString().trim();
  } catch {
    return "";
  }
})();
export const LOCK = JSON.parse(fixtureText("package-lock.json")) as {
  packages: Record<string, { integrity?: string; optional?: boolean }>;
};
export const REQUIRED_TARBALLS = Object.values(LOCK.packages).filter(
  (m) => m.integrity && !m.optional,
);
export const cacheReady =
  HOST_CACHE !== "" &&
  REQUIRED_TARBALLS.every((m) => existsSync(cachedTarball(HOST_CACHE, m.integrity!)));
export const runnable = toolchainInstalled && cacheReady;

/** The host shell as the sandbox, with npm forced offline (its cache is seeded). */
export class OfflineExecutor extends LocalTestExecutor {
  exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    return super.exec(command, {
      ...options,
      env: { ...options?.env, npm_config_offline: "true" },
    });
  }
}

export function seedCache(scratch: string): void {
  for (const meta of Object.values(LOCK.packages)) {
    if (!meta.integrity) continue;
    const from = cachedTarball(HOST_CACHE, meta.integrity);
    if (!existsSync(from)) continue; // another platform's optional package
    const to = cachedTarball(join(scratch, "npm-cache"), meta.integrity);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

export class MemoryEvidence implements EvidenceStore {
  readonly objects = new Map<RepairEvidenceKind, { body: Buffer; exitCode: number | null }>();
  failWrites = false;

  async write(params: { kind: RepairEvidenceKind; body: Uint8Array; exitCode?: number | null }) {
    if (this.failWrites) throw new RepairEvidenceError(503, "storage down");
    const body = Buffer.from(params.body);
    const existing = this.objects.get(params.kind);
    if (existing && !existing.body.equals(body))
      throw new RepairEvidenceError(409, "different bytes");
    this.objects.set(params.kind, { body, exitCode: params.exitCode ?? null });
    return { sha256: createHash("sha256").update(body).digest("hex"), sizeBytes: body.length };
  }

  async read(params: { kind: RepairEvidenceKind; sha256: string }) {
    const object = this.objects.get(params.kind);
    if (!object) throw new RepairEvidenceError(404, "missing");
    if (createHash("sha256").update(object.body).digest("hex") !== params.sha256) {
      throw new RepairEvidenceError(409, "digest");
    }
    return new Uint8Array(object.body);
  }

  text(kind: RepairEvidenceKind): string {
    return this.objects.get(kind)?.body.toString("utf8") ?? "";
  }
}

export const ORIGINAL: RepairOriginalCase = JSON.parse(readFileSync(ORIGINAL_CASE_FILE, "utf8"));

/** The fixture with the host's Node and npm standing in for the image's. */
export function hostFixture(overrides: Record<string, string | null> = {}) {
  const recipe = JSON.parse(fixtureText(".traceroot/repair.json"));
  recipe.install.npmMajor = hostNpmMajor;
  return fixtureRepo({
    ".traceroot/repair.json": JSON.stringify(recipe, null, 2),
    ".github/workflows/repair-gate.yml": fixtureText(".github/workflows/repair-gate.yml").replace(
      'node-version: "24.23.0"',
      `node-version: "${HOST_NODE}"`,
    ),
    ...overrides,
  });
}
