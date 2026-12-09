import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const findUniqueMock = vi.fn();
vi.mock("@traceroot/core", () => ({
  prisma: { oauthRefreshToken: { findUnique: (...args: unknown[]) => findUniqueMock(...args) } },
}));

import { logRefreshTokenReuse, storedRefreshToken } from "./refresh-reuse-log";

const NOW = new Date("2026-11-24T12:00:00Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const inSeconds = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
afterEach(() => {
  warn.mockClear();
  findUniqueMock.mockReset();
});

const rotated = (rotatedSecondsAgo: number, replayUntil: Date | null) => ({
  clientId: "client-1",
  revoked: ago(rotatedSecondsAgo),
  rotatedAt: ago(rotatedSecondsAgo),
  rotationReplayExpiresAt: replayUntil,
});

describe("refresh token reuse logging", () => {
  it("looks a token up in the provider's stored form: SHA-256, base64url, no padding", () => {
    const expected = createHash("sha256").update("abc").digest("base64").replace(/=+$/, "");
    expect(storedRefreshToken("abc")).toBe(expected.replace(/\+/g, "-").replace(/\//g, "_"));
  });

  it("logs a reuse inside the window with its client and age, never the token", async () => {
    findUniqueMock.mockResolvedValue(rotated(95, inSeconds(3505)));
    await logRefreshTokenReuse("secret-refresh-token", NOW);
    expect(findUniqueMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { token: storedRefreshToken("secret-refresh-token") } }),
    );
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[oauth] refresh token reused: client_id=client-1 age_s=95 within_reuse_window=true",
    );
    expect(String(warn.mock.calls[0][0])).not.toContain("secret-refresh-token");
  });

  it("logs a reuse after the window", async () => {
    findUniqueMock.mockResolvedValue(rotated(4000, ago(400)));
    await logRefreshTokenReuse("t", NOW);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[oauth] refresh token reused: client_id=client-1 age_s=4000 within_reuse_window=false",
    );
  });

  it("logs a revoked token that was never rotated apart", async () => {
    findUniqueMock.mockResolvedValue({
      clientId: "client-1",
      revoked: ago(120),
      rotatedAt: null,
      rotationReplayExpiresAt: null,
    });
    await logRefreshTokenReuse("t", NOW);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[oauth] revoked refresh token presented: client_id=client-1 age_s=120",
    );
  });

  it("logs nothing for a live token or an unknown one", async () => {
    findUniqueMock.mockResolvedValueOnce({
      clientId: "c",
      revoked: null,
      rotatedAt: null,
      rotationReplayExpiresAt: null,
    });
    await logRefreshTokenReuse("t", NOW);
    findUniqueMock.mockResolvedValueOnce(null);
    await logRefreshTokenReuse("t", NOW);
    expect(warn).not.toHaveBeenCalled();
  });
});
