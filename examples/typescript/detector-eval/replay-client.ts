/** Example-local member session adapter, not a public SDK authentication API. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Json, Replay } from "./grading.js";

export function normalizeHost(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Host must be an HTTP(S) origin");
  }
  if (
    !["https:", "http:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/"
  )
    throw new Error(
      "Host must be an HTTP(S) origin without credentials, path or query",
    );
  if (
    parsed.protocol === "http:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
  )
    throw new Error("Use HTTPS except for a loopback development host");
  return parsed.origin;
}
export type JsonRequest = (
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: Json,
) => Promise<Json>;
export const requestJson: JsonRequest = async (method, url, headers, body) => {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error(
      "Replay request failed; retry with the same idempotency key or replay id",
    );
  }
  if (response.status === 401 || response.status === 403)
    throw new Error(
      "Member access denied; run traceroot login and resume this replay",
    );
  if (!response.ok)
    throw new Error(`Replay request failed with HTTP ${response.status}`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Replay response is empty");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024)
        throw new Error("Replay response exceeds the example size bound");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  let result: unknown;
  try {
    result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Replay response is not JSON");
  }
  if (!result || typeof result !== "object" || Array.isArray(result))
    throw new Error("Replay response must be an object");
  return result as Json;
};

export function memberSession(
  host: string,
  authHost: string | undefined,
  useCliSession: boolean,
  env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): { session: string; authHost: string } {
  host = normalizeHost(host);
  const explicit = env.TRACEROOT_TOKEN?.trim();
  if (explicit) {
    if (explicit.toLowerCase().startsWith("tr-"))
      throw new Error(
        "Replay execution needs a member session, not an ingest API key",
      );
    return { session: explicit, authHost: normalizeHost(authHost ?? host) };
  }
  if (!useCliSession)
    throw new Error(
      "Run traceroot login and opt in with --use-cli-session, or set TRACEROOT_TOKEN",
    );
  const path =
    env.TRACEROOT_CREDENTIALS_PATH ||
    join(
      env.XDG_CONFIG_HOME || join(homedir(), ".config"),
      "traceroot",
      "credentials.json",
    );
  let store: unknown;
  try {
    store = JSON.parse(read(path));
  } catch {
    throw new Error(
      "No usable CLI credential; run traceroot login for the selected host",
    );
  }
  if (
    !store ||
    typeof store !== "object" ||
    (store as Json).version !== 1 ||
    !(store as Json).hosts ||
    typeof (store as Json).hosts !== "object" ||
    Array.isArray((store as Json).hosts)
  )
    throw new Error("Unsupported CLI credential format; run traceroot login");
  const entry = ((store as Json).hosts as Json)[host] as Json | undefined;
  if (
    !entry ||
    typeof entry.session_token !== "string" ||
    entry.session_token.trim() === ""
  )
    throw new Error("No member credential for the selected API host");
  const savedHost = entry.auth_host ?? host;
  if (typeof savedHost !== "string")
    throw new Error("Invalid selected member credential");
  const selectedAuth = normalizeHost(savedHost);
  if (authHost && normalizeHost(authHost) !== selectedAuth)
    throw new Error(
      "Auth host differs from the selected saved member credential",
    );
  return { session: entry.session_token.trim(), authHost: selectedAuth };
}

export class ReplayClient {
  private token?: string;
  private expiresAt = 0;
  private readonly host: string;
  private readonly authHost: string;
  constructor(
    host: string,
    authHost: string,
    private readonly session: string,
    private readonly request: JsonRequest = requestJson,
    private readonly clock = () => Date.now() / 1000,
    private readonly sleep = (seconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000)),
  ) {
    this.host = normalizeHost(host);
    this.authHost = normalizeHost(authHost);
  }
  private async call(method: string, path: string, body?: Json): Promise<Json> {
    if (!this.token || this.clock() >= this.expiresAt - 60) {
      const minted = await this.request(
        "POST",
        this.authHost + "/api/cli/token",
        {
          Authorization: "Bearer " + this.session,
          "Content-Type": "application/json",
        },
      );
      if (
        typeof minted.accessToken !== "string" ||
        minted.accessToken === "" ||
        typeof minted.expiresIn !== "number" ||
        !Number.isFinite(minted.expiresIn) ||
        minted.expiresIn <= 0 ||
        minted.expiresIn > 3600
      )
        throw new Error("Token mint returned an invalid token lifetime");
      this.token = minted.accessToken;
      this.expiresAt = this.clock() + minted.expiresIn;
    }
    return this.request(
      method,
      this.host + "/api/v1/public/detector-replays" + path,
      {
        Authorization: "Bearer " + this.token,
        "Content-Type": "application/json",
      },
      body,
    );
  }
  async submit(
    projectId: string,
    detectorId: string,
    versionId: string,
    key: string,
  ): Promise<string> {
    const result = await this.call("POST", "", {
      project_id: projectId,
      detector_id: detectorId,
      dataset_version_id: versionId,
      idempotency_key: key,
    });
    if (typeof result.replay_id !== "string" || result.replay_id === "")
      throw new Error("Replay submission did not return replay_id");
    return result.replay_id;
  }
  async poll(
    replayId: string,
    projectId: string,
    timeout = 120,
  ): Promise<Replay> {
    if (
      !replayId ||
      !Number.isFinite(timeout) ||
      timeout <= 0 ||
      timeout > 3600
    )
      throw new Error("A replay id and finite bounded timeout are required");
    const deadline = this.clock() + timeout;
    while (this.clock() < deadline) {
      let cursor: string | undefined;
      let result: Json = {};
      const seen = new Set<string>();
      const cases: unknown[] = [];
      let ended = false;
      for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
        const query = new URLSearchParams({
          project_id: projectId,
          limit: "100",
        });
        if (cursor) query.set("cursor", cursor);
        const page = await this.call(
          "GET",
          "/" + encodeURIComponent(replayId) + "?" + query,
        );
        if (page.replay_id !== replayId || !Array.isArray(page.cases))
          throw new Error("Replay page identity or cases are invalid");
        if (
          Object.keys(result).length &&
          ["configuration_hash", "dataset_version_id", "detector_id"].some(
            (k) => page[k] !== result[k],
          )
        )
          throw new Error("Replay provenance changed between pages");
        result = page;
        cases.push(...page.cases);
        if (page.next_cursor == null) {
          ended = true;
          break;
        }
        if (
          typeof page.next_cursor !== "string" ||
          page.next_cursor === "" ||
          seen.has(page.next_cursor)
        )
          throw new Error("Invalid or repeating replay page cursor");
        cursor = page.next_cursor;
        seen.add(cursor);
      }
      if (!ended)
        throw new Error("Replay pagination exceeds the example bound");
      if (
        ["completed", "completed_with_errors", "failed"].includes(
          String(result.status),
        )
      )
        return { ...result, cases, next_cursor: null } as unknown as Replay;
      await this.sleep(Math.min(1, Math.max(0, deadline - this.clock())));
    }
    throw new Error("Replay still pending; resume with the same --replay-id");
  }
}
