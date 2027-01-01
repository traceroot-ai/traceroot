import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { findFirst, decryptKey } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  decryptKey: vi.fn(),
}));

vi.mock("../lib/prisma.ts", () => ({
  prisma: { modelProvider: { findFirst } },
}));
vi.mock("../lib/encryption.ts", () => ({
  decryptKey,
}));

import {
  invalidateWorkspaceApiKeyCache,
  resolveWorkspaceApiKey,
} from "../lib/workspace-api-key.ts";

describe("resolveWorkspaceApiKey", () => {
  const envVar = "TEST_PROVIDER_API_KEY";

  beforeEach(() => {
    findFirst.mockReset();
    decryptKey.mockReset();
    delete process.env[envVar];
    invalidateWorkspaceApiKeyCache("ws-1");
    invalidateWorkspaceApiKeyCache("ws-2");
  });

  afterEach(() => {
    delete process.env[envVar];
  });

  it("ignores empty or whitespace-only decrypted keys and does not cache them", async () => {
    findFirst.mockResolvedValue({ keyCipher: "cipher-blank" });
    decryptKey.mockReturnValue("   ");
    process.env[envVar] = "env-fallback";

    await expect(resolveWorkspaceApiKey("ws-1", "openai", envVar)).resolves.toBe("env-fallback");

    // Next call must query DB again rather than returning the cached blank string.
    decryptKey.mockReturnValue("sk-fresh");
    await expect(resolveWorkspaceApiKey("ws-1", "openai", envVar)).resolves.toBe("sk-fresh");
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it("caches valid BYOK keys and evicts them via invalidateWorkspaceApiKeyCache", async () => {
    findFirst.mockResolvedValue({ keyCipher: "cipher-1" });
    decryptKey.mockReturnValue("sk-old");

    await expect(resolveWorkspaceApiKey("ws-1", "openai", envVar)).resolves.toBe("sk-old");
    await expect(resolveWorkspaceApiKey("ws-1", "openai", envVar)).resolves.toBe("sk-old");
    expect(findFirst).toHaveBeenCalledTimes(1);

    decryptKey.mockReturnValue("sk-new");
    invalidateWorkspaceApiKeyCache("ws-1", "openai");
    await expect(resolveWorkspaceApiKey("ws-1", "openai", envVar)).resolves.toBe("sk-new");
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it("does not cache a lookup that was in flight during invalidation", async () => {
    let finishLookup!: (row: { keyCipher: string }) => void;
    findFirst.mockReturnValueOnce(new Promise((resolve) => (finishLookup = resolve)));
    decryptKey.mockReturnValue("sk-old");

    const pending = resolveWorkspaceApiKey("ws-1", "openai", envVar);
    invalidateWorkspaceApiKeyCache("ws-1", "openai");
    finishLookup({ keyCipher: "cipher-old" });
    await pending;

    findFirst.mockResolvedValue({ keyCipher: "cipher-new" });
    decryptKey.mockReturnValue("sk-new");
    await expect(resolveWorkspaceApiKey("ws-1", "openai", envVar)).resolves.toBe("sk-new");
  });

  it("evicts all providers for a workspace without affecting other workspaces", async () => {
    findFirst.mockResolvedValue({ keyCipher: "cipher" });
    decryptKey.mockReturnValue("sk-1");

    await resolveWorkspaceApiKey("ws-1", "openai", envVar);
    await resolveWorkspaceApiKey("ws-1", "anthropic", envVar);
    await resolveWorkspaceApiKey("ws-2", "openai", envVar);
    expect(findFirst).toHaveBeenCalledTimes(3);

    invalidateWorkspaceApiKeyCache("ws-1");
    await resolveWorkspaceApiKey("ws-1", "openai", envVar);
    await resolveWorkspaceApiKey("ws-1", "anthropic", envVar);
    await resolveWorkspaceApiKey("ws-2", "openai", envVar);
    expect(findFirst).toHaveBeenCalledTimes(5);
  });
});
