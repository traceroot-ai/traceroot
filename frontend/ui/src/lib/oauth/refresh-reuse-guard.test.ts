import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkRefreshTokenReuse,
  oauthRefreshReuseGuard,
  storedRefreshToken,
  type RefreshReuseStore,
} from "./refresh-reuse-guard";

vi.mock("@traceroot/core", () => ({ prisma: {} }));

const NOW = new Date("2026-11-24T12:00:00Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const inSeconds = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
afterEach(() => warn.mockClear());

type Row = Awaited<ReturnType<RefreshReuseStore["lookup"]>>;

const rotated = (rotatedSecondsAgo: number, replayUntil: Date | null): Row => ({
  clientId: "client-1",
  userId: "user-1",
  expiresAt: new Date("2100-01-01T00:00:00Z"),
  revoked: ago(rotatedSecondsAgo),
  rotatedAt: ago(rotatedSecondsAgo),
  rotationReplayExpiresAt: replayUntil,
});

function storeWith(row: Row) {
  return {
    lookup: vi.fn<RefreshReuseStore["lookup"]>(async () => row),
    revokeConnection: vi.fn<RefreshReuseStore["revokeConnection"]>(async () => {}),
  };
}

describe("refresh token reuse", () => {
  it("looks a token up in the provider's stored form: SHA-256, base64url, no padding", () => {
    const expected = createHash("sha256").update("abc").digest("base64").replace(/=+$/, "");
    expect(storedRefreshToken("abc")).toBe(expected.replace(/\+/g, "-").replace(/\//g, "_"));
  });

  it("only logs a reuse inside the window, with its client and age, never the token", async () => {
    const store = storeWith(rotated(95, inSeconds(3505)));
    await checkRefreshTokenReuse("secret-refresh-token", store, NOW);
    expect(store.lookup).toHaveBeenCalledWith(storedRefreshToken("secret-refresh-token"));
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[oauth] refresh token reused: client_id=client-1 age_s=95 within_reuse_window=true",
    );
    expect(String(warn.mock.calls[0][0])).not.toContain("secret-refresh-token");
    expect(store.revokeConnection).not.toHaveBeenCalled();
  });

  it("revokes the connection after the window, so issued access tokens stop working", async () => {
    const store = storeWith(rotated(4000, ago(400)));
    await checkRefreshTokenReuse("t", store, NOW);
    expect(store.revokeConnection).toHaveBeenCalledExactlyOnceWith("user-1", "client-1");
    expect(warn.mock.calls.map(([line]) => line)).toEqual([
      "[oauth] refresh token reused: client_id=client-1 age_s=4000 within_reuse_window=false",
      "[oauth] connection revoked after refresh token reuse: client_id=client-1",
    ]);
    expect(warn.mock.calls.join(" ")).not.toContain("user-1");
  });

  it("revokes the connection for a revoked token that was never rotated, logged apart", async () => {
    const store = storeWith({
      clientId: "client-1",
      userId: "user-1",
      expiresAt: new Date("2100-01-01T00:00:00Z"),
      revoked: ago(120),
      rotatedAt: null,
      rotationReplayExpiresAt: null,
    });
    await checkRefreshTokenReuse("secret-refresh-token", store, NOW);
    expect(warn.mock.calls[0][0]).toBe(
      "[oauth] revoked refresh token presented: client_id=client-1 age_s=120",
    );
    expect(String(warn.mock.calls[0][0])).not.toContain("secret-refresh-token");
    expect(store.revokeConnection).toHaveBeenCalledExactlyOnceWith("user-1", "client-1");
  });

  it("leaves the connection for another client's token or an expired one, as the provider does", async () => {
    const stolen = storeWith(rotated(4000, ago(400)));
    await checkRefreshTokenReuse("t", stolen, NOW, "client-2");
    expect(stolen.revokeConnection).not.toHaveBeenCalled();

    const expired = storeWith({ ...rotated(4000, ago(400))!, expiresAt: ago(1) });
    await checkRefreshTokenReuse("t", expired, NOW, "client-1");
    expect(expired.revokeConnection).not.toHaveBeenCalled();

    const same = storeWith(rotated(4000, ago(400)));
    await checkRefreshTokenReuse("t", same, NOW, "client-1");
    expect(same.revokeConnection).toHaveBeenCalledOnce();
  });

  it("does nothing for a live token or an unknown one", async () => {
    const live = storeWith({
      clientId: "c",
      userId: "u",
      expiresAt: new Date("2100-01-01T00:00:00Z"),
      revoked: null,
      rotatedAt: null,
      rotationReplayExpiresAt: null,
    });
    const unknown = storeWith(null);
    await checkRefreshTokenReuse("t", live, NOW);
    await checkRefreshTokenReuse("t", unknown, NOW);
    expect(warn).not.toHaveBeenCalled();
    expect(live.revokeConnection).not.toHaveBeenCalled();
    expect(unknown.revokeConnection).not.toHaveBeenCalled();
  });
});

describe("the reuse guard hook", () => {
  const store = storeWith(rotated(10, inSeconds(10)));
  const [hook] = oauthRefreshReuseGuard(store).hooks.before;
  const run = (body: Record<string, unknown>) =>
    (hook.handler as unknown as (c: unknown) => Promise<unknown>)({ body, context: {} });

  afterEach(() => {
    store.lookup.mockClear();
    store.revokeConnection.mockClear();
  });

  it("matches only the token endpoint", () => {
    expect(hook.matcher({ path: "/oauth2/token" } as never)).toBe(true);
    expect(hook.matcher({ path: "/oauth2/revoke" } as never)).toBe(false);
  });

  it("checks refresh grants only and never changes the request", async () => {
    expect(await run({ grant_type: "refresh_token", refresh_token: "r" })).toBeUndefined();
    expect(store.lookup).toHaveBeenCalledTimes(1);
    await run({ grant_type: "authorization_code", code: "c" });
    await run({ grant_type: "refresh_token" });
    expect(store.lookup).toHaveBeenCalledTimes(1);
  });

  it("does not fail the request when the lookup or the revocation fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    store.lookup.mockRejectedValueOnce(new Error("db down"));
    await expect(run({ grant_type: "refresh_token", refresh_token: "r" })).resolves.toBeUndefined();
    store.lookup.mockResolvedValueOnce(rotated(4000, null));
    store.revokeConnection.mockRejectedValueOnce(new Error("db down"));
    await expect(run({ grant_type: "refresh_token", refresh_token: "r" })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});
