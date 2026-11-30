import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  logRefreshTokenReuse,
  oauthRefreshReuseLog,
  storedRefreshToken,
  type FindRefreshToken,
} from "./refresh-reuse-log";

vi.mock("@traceroot/core", () => ({ prisma: {} }));

const NOW = new Date("2026-11-24T12:00:00Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const inSeconds = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
afterEach(() => warn.mockClear());

type Row = Awaited<ReturnType<FindRefreshToken>>;

const rotated = (rotatedSecondsAgo: number, replayUntil: Date | null): Row => ({
  clientId: "client-1",
  revoked: ago(rotatedSecondsAgo),
  rotatedAt: ago(rotatedSecondsAgo),
  rotationReplayExpiresAt: replayUntil,
});

const finding = (row: Row) => vi.fn<FindRefreshToken>(async () => row);

describe("refresh token reuse logging", () => {
  it("looks a token up in the provider's stored form: SHA-256, base64url, no padding", () => {
    const expected = createHash("sha256").update("abc").digest("base64").replace(/=+$/, "");
    expect(storedRefreshToken("abc")).toBe(expected.replace(/\+/g, "-").replace(/\//g, "_"));
  });

  it("logs a reuse inside the window with its client and age, never the token", async () => {
    const find = finding(rotated(95, inSeconds(3505)));
    await logRefreshTokenReuse("secret-refresh-token", find, NOW);
    expect(find).toHaveBeenCalledWith(storedRefreshToken("secret-refresh-token"));
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[oauth] refresh token reused: client_id=client-1 age_s=95 within_reuse_window=true",
    );
    expect(String(warn.mock.calls[0][0])).not.toContain("secret-refresh-token");
  });

  it("logs a reuse after the window", async () => {
    await logRefreshTokenReuse("t", finding(rotated(4000, ago(400))), NOW);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[oauth] refresh token reused: client_id=client-1 age_s=4000 within_reuse_window=false",
    );
  });

  it("logs a revoked token that was never rotated apart", async () => {
    const find = finding({
      clientId: "client-1",
      revoked: ago(120),
      rotatedAt: null,
      rotationReplayExpiresAt: null,
    });
    await logRefreshTokenReuse("t", find, NOW);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[oauth] revoked refresh token presented: client_id=client-1 age_s=120",
    );
  });

  it("logs nothing for a live token or an unknown one", async () => {
    const live = finding({
      clientId: "c",
      revoked: null,
      rotatedAt: null,
      rotationReplayExpiresAt: null,
    });
    await logRefreshTokenReuse("t", live, NOW);
    await logRefreshTokenReuse("t", finding(null), NOW);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("the reuse log hook", () => {
  const find = finding(rotated(10, inSeconds(10)));
  const [hook] = oauthRefreshReuseLog(find).hooks.before;
  const run = (body: Record<string, unknown>) =>
    (hook.handler as unknown as (c: unknown) => Promise<unknown>)({ body, context: {} });

  afterEach(() => find.mockClear());

  it("matches only the token endpoint", () => {
    expect(hook.matcher({ path: "/oauth2/token" } as never)).toBe(true);
    expect(hook.matcher({ path: "/oauth2/revoke" } as never)).toBe(false);
  });

  it("checks refresh grants only and never changes the request", async () => {
    expect(await run({ grant_type: "refresh_token", refresh_token: "r" })).toBeUndefined();
    expect(find).toHaveBeenCalledTimes(1);
    await run({ grant_type: "authorization_code", code: "c" });
    await run({ grant_type: "refresh_token" });
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("does not fail the request when the lookup fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    find.mockRejectedValueOnce(new Error("db down"));
    await expect(run({ grant_type: "refresh_token", refresh_token: "r" })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});
