import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  readRepairEvidence,
  RepairEvidenceError,
  writeRepairEvidence,
} from "../evidence-client.ts";

const BYTES = new TextEncoder().encode('{"status":"completed"}\n');
const SHA = createHash("sha256").update(BYTES).digest("hex");
const options = (fetchImpl: typeof fetch) => ({
  backendUrl: "http://rest.internal:8000",
  secret: "test-secret",
  fetch: fetchImpl,
});

function answer(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("writeRepairEvidence", () => {
  it("PUTs the bytes with the internal secret to the attempt's kind", async () => {
    const fetchMock = vi.fn(async () =>
      answer({
        kind: "reproduction_output",
        sha256: SHA,
        size_bytes: BYTES.length,
        exit_code: 1,
        created: true,
      }),
    );
    const result = await writeRepairEvidence(
      {
        projectId: "proj-1",
        attemptId: "att_1",
        kind: "reproduction_output",
        body: BYTES,
        exitCode: 1,
      },
      options(fetchMock as unknown as typeof fetch),
    );
    expect(result.created).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.toString()).toBe(
      "http://rest.internal:8000/api/v1/internal/repair-evidence/proj-1/att_1/reproduction_output?exit_code=1",
    );
    expect(init.method).toBe("PUT");
    expect((init.headers as Record<string, string>)["X-Internal-Secret"]).toBe("test-secret");
  });

  it("refuses a digest that does not match the bytes sent", async () => {
    const fetchMock = vi.fn(async () =>
      answer({
        kind: "reproduction_run",
        sha256: "0".repeat(64),
        size_bytes: BYTES.length,
        exit_code: null,
        created: true,
      }),
    );
    await expect(
      writeRepairEvidence(
        { projectId: "proj-1", attemptId: "att_1", kind: "reproduction_run", body: BYTES },
        options(fetchMock as unknown as typeof fetch),
      ),
    ).rejects.toThrow(/different digest/);
  });

  it("refuses ids that could change the storage path, before any call", async () => {
    const fetchMock = vi.fn();
    for (const [projectId, attemptId] of [
      ["..", "att_1"],
      ["proj-1", "a/b"],
      ["proj-1", "%2e%2e"],
      ["", "att_1"],
    ]) {
      await expect(
        writeRepairEvidence(
          { projectId, attemptId, kind: "reproduction_run", body: BYTES },
          options(fetchMock as unknown as typeof fetch),
        ),
      ).rejects.toBeInstanceOf(RepairEvidenceError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an exit code on a kind that is not process output", async () => {
    const fetchMock = vi.fn();
    await expect(
      writeRepairEvidence(
        {
          projectId: "proj-1",
          attemptId: "att_1",
          kind: "candidate_diff",
          body: BYTES,
          exitCode: 0,
        },
        options(fetchMock as unknown as typeof fetch),
      ),
    ).rejects.toThrow(/no exit code/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces the backend's refusal with its status", async () => {
    const fetchMock = vi.fn(
      async () => new Response('{"detail":"already stored"}', { status: 409 }),
    );
    const error = await writeRepairEvidence(
      { projectId: "proj-1", attemptId: "att_1", kind: "reproduction_run", body: BYTES },
      options(fetchMock as unknown as typeof fetch),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RepairEvidenceError);
    expect((error as RepairEvidenceError).status).toBe(409);
  });

  it("falls back to the default backend when BACKEND_INTERNAL_URL is set but empty", async () => {
    const previous = process.env.BACKEND_INTERNAL_URL;
    process.env.BACKEND_INTERNAL_URL = "";
    try {
      const fetchMock = vi.fn(async () =>
        answer({
          kind: "reproduction_run",
          sha256: SHA,
          size_bytes: BYTES.length,
          exit_code: null,
          created: true,
        }),
      );
      await writeRepairEvidence(
        { projectId: "proj-1", attemptId: "att_1", kind: "reproduction_run", body: BYTES },
        { secret: "test-secret", fetch: fetchMock as unknown as typeof fetch },
      );
      const [url] = fetchMock.mock.calls[0] as unknown as [URL];
      expect(url.origin).toBe("http://localhost:8000");
    } finally {
      if (previous === undefined) delete process.env.BACKEND_INTERNAL_URL;
      else process.env.BACKEND_INTERNAL_URL = previous;
    }
  });

  it.each(["", "  ", "changeme"])("does not call with %j as the secret", async (secret) => {
    const fetchMock = vi.fn();
    await expect(
      writeRepairEvidence(
        { projectId: "proj-1", attemptId: "att_1", kind: "reproduction_run", body: BYTES },
        { backendUrl: "http://x", secret, fetch: fetchMock as unknown as typeof fetch },
      ),
    ).rejects.toThrow(/INTERNAL_API_SECRET/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("readRepairEvidence", () => {
  it("returns bytes whose digest matches the header and the expected digest", async () => {
    const fetchMock = vi.fn(
      async () => new Response(BYTES, { headers: { "x-evidence-sha256": SHA } }),
    );
    const result = await readRepairEvidence(
      { projectId: "proj-1", attemptId: "att_1", kind: "reproduction_run", sha256: SHA },
      options(fetchMock as unknown as typeof fetch),
    );
    expect(result.sha256).toBe(SHA);
    expect(new TextDecoder().decode(result.bytes)).toBe('{"status":"completed"}\n');
    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("sha256")).toBe(SHA);
  });

  it("rejects bytes that do not hash to what the backend declared", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(new TextEncoder().encode("tampered"), {
          headers: { "x-evidence-sha256": SHA },
        }),
    );
    await expect(
      readRepairEvidence(
        { projectId: "proj-1", attemptId: "att_1", kind: "reproduction_run" },
        options(fetchMock as unknown as typeof fetch),
      ),
    ).rejects.toThrow(/integrity/);
  });

  it("rejects bytes that are not the expected digest", async () => {
    const other = new TextEncoder().encode("other");
    const otherSha = createHash("sha256").update(other).digest("hex");
    const fetchMock = vi.fn(
      async () => new Response(other, { headers: { "x-evidence-sha256": otherSha } }),
    );
    await expect(
      readRepairEvidence(
        { projectId: "proj-1", attemptId: "att_1", kind: "reproduction_run", sha256: SHA },
        options(fetchMock as unknown as typeof fetch),
      ),
    ).rejects.toThrow(/integrity/);
  });

  it("refuses a malformed expected digest before any call", async () => {
    const fetchMock = vi.fn();
    await expect(
      readRepairEvidence(
        { projectId: "proj-1", attemptId: "att_1", kind: "reproduction_run", sha256: "ABC" },
        options(fetchMock as unknown as typeof fetch),
      ),
    ).rejects.toThrow(/sha256/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
