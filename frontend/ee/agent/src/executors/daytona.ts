import { Daytona } from "@daytonaio/sdk";
import type { Sandbox, SandboxState } from "@daytonaio/sdk";
import { getProxyForUrl } from "proxy-from-env";
import { Pool, ProxyAgent, type buildConnector } from "undici";
import type { Executor, ExecResult, ExecOptions } from "./interface.js";

const API_URL = "https://app.daytona.io/api";

// An ephemeral sandbox is deleted as soon as it stops, so these states mean it
// is on its way out or already gone.
const GONE_STATES: ReadonlySet<SandboxState> = new Set<SandboxState>([
  "stopping",
  "stopped",
  "destroying",
  "destroyed",
]);

// A lookup this slow must not hold up a turn.
const LOOKUP_TIMEOUT_MS = 5_000;

/** A reason the lookup gives itself, safe to log as written. */
class LookupError extends Error {}

// The SDK's HTTP client picks its proxy with getProxyForUrl, and Node's fetch
// ignores proxy settings, so the lookup asks the same function. The client also
// skips the proxy for NO_PROXY entries written with a trailing dot or brackets,
// and leaves proxying to Node under NODE_USE_ENV_PROXY; the lookup doesn't.
// null: the setting can't be used, which has been reported once.
let lookupProxySetting: string | null | undefined;

function lookupProxy(): string | null {
  if (lookupProxySetting === undefined) {
    lookupProxySetting = getProxyForUrl(API_URL);
    if (lookupProxySetting && !URL.canParse(lookupProxySetting)) {
      lookupProxySetting = null;
      // The setting can carry a password, so neither it nor the error is logged.
      console.warn(
        "[DaytonaExecutor] The proxy setting for Daytona can't be parsed; expired sandboxes won't be detected",
      );
    }
  }
  return lookupProxySetting;
}

/**
 * Why a lookup failed, in words that are safe to log. An error's own text can
 * quote the proxy URL with its password, so only the lookup's own reasons, the
 * error's name and a system error code are kept.
 */
function lookupFailure(error: unknown): string {
  if (error instanceof LookupError) return error.message;
  if (!(error instanceof Error)) return "unknown error";
  if (error.name === "TimeoutError") return `no answer within ${LOOKUP_TIMEOUT_MS / 1000} s`;
  const code =
    (error.cause as { code?: unknown } | undefined)?.code ?? (error as { code?: unknown }).code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
    ? `${error.name} (${code})`
    : error.name;
}

/**
 * Whether Daytona has deleted the sandbox, or is about to. "Not found" is taken
 * as deleted, though Daytona can also answer that when its own lookup fails. Any
 * other failure keeps the sandbox, and the tool call reports what is wrong.
 *
 * Not the SDK's refreshData(): it can't be cancelled, and it copies whatever
 * comes back into the sandbox it was called on, so a bad answer loses the id.
 */
async function isGone(sandboxId: string): Promise<boolean> {
  // As the SDK's client does. fetch would refuse a key with a line break in it.
  const apiKey = (process.env.DAYTONA_API_KEY ?? "").replace(/[^\x20-\x7e]/g, "");
  const proxy = lookupProxy();
  if (proxy === null) return false;
  let signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  let transport: ProxyAgent | undefined;
  let proxyClient: Pool | undefined;
  const proxySockets = new Set<{ destroy(): void }>();
  if (proxy) {
    // One tunnel attempt per lookup. When the proxy closes the tunnel, undici
    // otherwise reconnects as fast as it can until the time limit.
    const tunnelFailed = new AbortController();
    try {
      // As the SDK's client: only the proxy's address is used, and the login is
      // the user name and password as written, sent whenever there is a user name.
      const url = new URL(proxy);
      const login = url.username
        ? `Basic ${Buffer.from(`${url.username}:${url.password}`).toString("base64")}`
        : undefined;
      transport = new ProxyAgent({
        uri: `${url.protocol}//${url.host}`,
        ...(login ? { token: login } : {}),
        clientFactory: (origin, options) => {
          const { connect } = options as { connect: buildConnector.connector };
          proxyClient = new Pool(origin, {
            ...options,
            connect: (connectOptions, callback) =>
              connect(connectOptions, (...result) => {
                if (result[1]) proxySockets.add(result[1]);
                callback(...result);
              }),
          });
          return proxyClient;
        },
        factory: (origin, options) =>
          new Pool(origin, options).on("connectionError", () =>
            tunnelFailed.abort(new LookupError("connecting to Daytona through the proxy failed")),
          ),
      });
    } catch {
      lookupProxySetting = null;
      console.warn(
        "[DaytonaExecutor] The proxy setting for Daytona can't be used; expired sandboxes won't be detected",
      );
      return false;
    }
    signal = AbortSignal.any([signal, tunnelFailed.signal]);
  }
  try {
    // Kept untyped: undici's dispatcher works with Node's fetch, but its type
    // isn't the one in Node's fetch types.
    const options = {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
      ...(transport ? { dispatcher: transport } : {}),
    };
    const res = await fetch(`${API_URL}/sandbox/${encodeURIComponent(sandboxId)}`, options);
    if (res.status === 404) return true;
    if (!res.ok) throw new LookupError(`HTTP ${res.status}`);
    const { state } = (await res.json()) as { state?: SandboxState };
    if (state === undefined) throw new LookupError("the answer has no sandbox state");
    return GONE_STATES.has(state);
  } catch (error) {
    console.warn(
      `[DaytonaExecutor] Could not look up sandbox ${sandboxId}, keeping it: ${lookupFailure(error)}`,
    );
    return false;
  } finally {
    // Destroying the agent alone leaves open a tunnel whose TLS handshake hangs.
    // So first the proxy client, which would otherwise retry its tunnel request,
    // then the connections it opened, the tunnel among them.
    void proxyClient?.destroy().catch(() => {});
    for (const socket of proxySockets) socket.destroy();
    void transport?.destroy().catch(() => {});
  }
}

export class DaytonaExecutor implements Executor {
  private daytona: Daytona | null = null;
  private sandbox: Sandbox | null = null;
  private workDir = "";
  // The sandbox was dropped as gone and no new one has been created yet. It
  // outlives the call that dropped it, since that turn may fail before the
  // model is told.
  private lost = false;

  async init(): Promise<void> {
    console.log("[DaytonaExecutor] Creating sandbox...");

    this.daytona = new Daytona({
      apiKey: process.env.DAYTONA_API_KEY,
      apiUrl: API_URL,
      target: "us",
    });

    // Plain ubuntu:24.04 — a tiny, near-always-warm base (no custom snapshot to
    // build or cold-pull). We install tools at runtime below; the cost lands once
    // per session (init is cached per session, guarded by isReady()).
    this.sandbox = await this.daytona.create(
      {
        image: "ubuntu:24.04",
        ephemeral: true,
        autoStopInterval: 15,
        labels: { "traceroot.session": "true" },
      },
      { timeout: 60 },
    );
    this.lost = false;

    // Use /workspace consistently with DockerExecutor regardless of what Daytona reports
    this.workDir = "/workspace";
    await this.sandbox.process.executeCommand(
      "mkdir -p /workspace/repos /workspace/traces /workspace/notes",
    );

    // Install required tools. ca-certificates is essential: cloneRepo uses the
    // system `git` CLI (a fresh process that reads the on-disk trust store), so
    // certs must be present before any HTTPS clone. We intentionally do NOT rely
    // on Daytona's native go-git here — its daemon caches an empty cert pool at
    // boot on this image, so its in-process TLS can't be fixed by a later apt.
    await this.sandbox.process.executeCommand(
      "apt-get update -qq && apt-get install -y -qq ca-certificates git jq curl > /dev/null 2>&1 || true",
    );

    console.log(`[DaytonaExecutor] Sandbox ready, workDir: ${this.workDir}`);
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    if (!this.sandbox) throw new Error("Sandbox not initialized");

    const result = await this.sandbox.process.executeCommand(
      command,
      undefined,
      options?.env,
      options?.timeout,
    );

    return {
      stdout: result.result ?? "",
      stderr: result.exitCode !== 0 ? (result.result ?? "") : "",
      code: result.exitCode ?? 1,
    };
  }

  getWorkspacePath(): string {
    return this.workDir;
  }

  async writeFile(path: string, content: string): Promise<void> {
    if (!this.sandbox) throw new Error("Sandbox not initialized");
    await this.sandbox.fs.uploadFile(Buffer.from(content), path);
  }

  async readFile(path: string): Promise<string> {
    if (!this.sandbox) throw new Error("Sandbox not initialized");
    const buf = await this.sandbox.fs.downloadFile(path);
    return buf.toString();
  }

  isReady(): boolean {
    return this.sandbox !== null;
  }

  /**
   * The sandbox auto-stops after `autoStopInterval` idle minutes, and an
   * ephemeral one is then deleted, so a session that sits idle that long holds a
   * handle to nothing.
   */
  async dropIfGone(): Promise<boolean> {
    const sandbox = this.sandbox;
    if (!sandbox) return this.lost;
    if (!(await isGone(sandbox.id))) return false;
    // It may have been destroyed or replaced while the lookup was pending.
    if (this.sandbox !== sandbox) return false;
    console.log(
      `[DaytonaExecutor] Sandbox ${sandbox.id} is gone; the next tool call creates a new one`,
    );
    this.sandbox = null;
    this.lost = true;
    return true;
  }

  async destroy(): Promise<void> {
    if (!this.sandbox) return;
    console.log("[DaytonaExecutor] Destroying sandbox...");
    try {
      await this.sandbox.delete();
    } catch {
      // Ignore errors during cleanup
    }
    this.sandbox = null;
  }

  // Git Support
  //
  // The executor owns cloning (hasNativeGit=true), but deliberately uses the
  // system `git` CLI rather than Daytona's native `sandbox.git.clone()` (go-git):
  //   - go-git is a pure-Go reimplementation with no Git LFS support, weak
  //     submodule handling, and worse behavior on large repos / protocol v2 —
  //     bad properties for cloning arbitrary customer repos.
  //   - the CLI is a fresh process that reads the on-disk CA store, sidestepping
  //     the daemon's boot-cached trust store entirely.
  // The token is passed via GIT_ASKPASS + env (base64 out-of-band), so it never
  // lands in argv, the clone URL, or .git/config.

  hasNativeGit(): boolean {
    return true;
  }

  async cloneRepo(
    url: string,
    path: string,
    options?: { ref?: string; username?: string; password?: string },
  ): Promise<void> {
    if (!this.sandbox) throw new Error("Sandbox not initialized");

    const username = options?.username || "x-access-token";
    const password = options?.password ?? "";
    const ref = options?.ref;

    // Askpass helper: git calls this for credential prompts; it echoes the
    // creds we hand it via env. Keeps secrets out of argv and the URL.
    const askpassPath = "/tmp/git-askpass.sh";
    await this.writeFile(
      askpassPath,
      [
        "#!/bin/sh",
        'case "$1" in',
        '  Username*) printf "%s" "$GIT_USERNAME" ;;',
        '  Password*) printf "%s" "$GIT_PASSWORD" ;;',
        "esac",
        "",
      ].join("\n"),
    );
    await this.exec(`chmod +x ${askpassPath}`);

    // URL/ref/path flow through env and are referenced as quoted "$VARS", never
    // interpolated into the command string — so a hostile branch name or ref
    // (e.g. from a trace's git_ref) can't break quoting or inject shell. This is
    // the structured-arg safety go-git gave us, kept on the CLI path.
    // credential.helper= and core.hooksPath=/dev/null neutralize any inherited
    // credential helper / repo hooks (defense-in-depth, mirrors Daytona's daemon).
    const base = `git -c credential.helper= -c core.hooksPath=/dev/null`;
    const isCommitSha = ref !== undefined && /^[0-9a-f]{7,40}$/i.test(ref);

    let inner: string;
    if (!ref) {
      inner = `${base} clone --depth 1 -- "$GIT_URL" "$GIT_DEST"`;
    } else if (isCommitSha) {
      // A SHA isn't a fetchable ref name — full clone, then checkout.
      inner = `${base} clone -- "$GIT_URL" "$GIT_DEST" && ${base} -C "$GIT_DEST" checkout "$GIT_REF"`;
    } else {
      // Branch or tag.
      inner = `${base} clone --depth 1 --branch "$GIT_REF" -- "$GIT_URL" "$GIT_DEST"`;
    }

    // Merge stderr→stdout: Daytona's exec only surfaces stdout, and git writes
    // progress + errors to stderr.
    const result = await this.exec(`( ${inner} ) 2>&1`, {
      timeout: 180,
      env: {
        GIT_ASKPASS: askpassPath,
        GIT_TERMINAL_PROMPT: "0",
        GIT_USERNAME: username,
        GIT_PASSWORD: password,
        GIT_URL: url,
        GIT_DEST: path,
        ...(ref ? { GIT_REF: ref } : {}),
      },
    });

    if (result.code !== 0) {
      const output = result.stderr || result.stdout || "";
      const sanitized = password ? output.replaceAll(password, "[REDACTED]") : output;
      throw new Error(`git clone failed (exit ${result.code}): ${sanitized.trim()}`);
    }
  }
}
