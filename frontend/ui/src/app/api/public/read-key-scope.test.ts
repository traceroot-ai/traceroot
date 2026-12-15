/**
 * A `read`-scoped API key against the real SDK reporting write handlers.
 *
 * None of these routes asks for a scope: `resolveApiKeyProject` derives the
 * floor from the method (`ingest` for anything but GET/HEAD), and
 * `requireEvalApiKeyProject` inherits it. This drives every dataset and
 * evaluation-run write handler with a read key and proves each one refuses it
 * with the read-only message before touching anything but the key lookup. The
 * prisma stand-in throws on any other model, so a handler that went on to read
 * or write project data would fail here rather than pass quietly.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
  NextRequest: class {},
}));

const accessKey = vi.hoisted(() => ({ findUnique: vi.fn(), update: vi.fn() }));

vi.mock("@/lib/server/cloud", () => ({ isCloud: () => false }));
vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const prisma = new Proxy(
    {},
    {
      get(_target, model) {
        if (model === "accessKey") return accessKey;
        throw new Error(`a refused request reached prisma.${String(model)}`);
      },
    },
  );
  return { ...actual, prisma };
});

import { POST as upsertDataset } from "./datasets/route";
import { PATCH as updateDataset } from "./datasets/[datasetId]/route";
import { POST as createDatasetVersion } from "./datasets/[datasetId]/versions/route";
import { POST as registerRun } from "./evaluation-runs/route";
import { POST as completeRun } from "./evaluation-runs/[runId]/complete/route";
import { POST as upsertResult } from "./evaluation-runs/[runId]/results/route";
import { POST as addScores } from "./evaluation-runs/[runId]/results/[testCaseId]/scores/route";

const READ_ONLY =
  "This API key is read-only: it can read project data but cannot send telemetry, make changes, or manage project settings.";

type Handler = (request: Request, context: { params: Promise<never> }) => Promise<unknown>;

function keyRow(scope: string) {
  return {
    id: "key-1",
    scope,
    expireTime: null,
    project: { id: "proj-1", name: "Proj", deleteTime: null, workspace: { id: "ws-1" } },
  };
}

function writeRequest(method: string): Request {
  return new Request("http://localhost/api/public/any", {
    method,
    headers: { authorization: "Bearer tr-test-key", "content-type": "application/json" },
    body: JSON.stringify({}),
  });
}

const params = {
  params: Promise.resolve({ datasetId: "ds_1", runId: "run_1", testCaseId: "tc_1" }),
} as unknown as { params: Promise<never> };

const WRITES: Array<[string, string, Handler]> = [
  ["POST /datasets", "POST", upsertDataset as unknown as Handler],
  ["PATCH /datasets/[datasetId]", "PATCH", updateDataset as unknown as Handler],
  ["POST /datasets/[datasetId]/versions", "POST", createDatasetVersion as unknown as Handler],
  ["POST /evaluation-runs", "POST", registerRun as unknown as Handler],
  ["POST /evaluation-runs/[runId]/complete", "POST", completeRun as unknown as Handler],
  ["POST /evaluation-runs/[runId]/results", "POST", upsertResult as unknown as Handler],
  [
    "POST /evaluation-runs/[runId]/results/[testCaseId]/scores",
    "POST",
    addScores as unknown as Handler,
  ],
];

beforeEach(() => {
  accessKey.findUnique.mockReset();
  accessKey.update.mockReset();
  accessKey.update.mockResolvedValue({});
});

describe("SDK reporting writes with a read-only key", () => {
  it.each(WRITES)(
    "%s refuses a read key with the read-only message",
    async (_name, method, handler) => {
      accessKey.findUnique.mockResolvedValue(keyRow("read"));
      const res = (await handler(writeRequest(method), params)) as {
        status: number;
        json: () => Promise<unknown>;
      };
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: READ_ONLY });
    },
  );

  it.each(WRITES)(
    "%s gets past authorization with an ingest key",
    async (_name, method, handler) => {
      // An ingest key is admitted, so the handler goes on to project data — which
      // the stand-in refuses. Reaching it is the proof the key was not refused.
      accessKey.findUnique.mockResolvedValue(keyRow("ingest"));
      let outcome: unknown;
      try {
        outcome = await handler(writeRequest(method), params);
      } catch (error) {
        outcome = error;
      }
      if (outcome instanceof Error) {
        expect(outcome.message).toMatch(/reached prisma\./);
      } else {
        // A handler that validates its body first answers 4xx — never the scope refusal.
        const res = outcome as { status: number; json: () => Promise<unknown> };
        expect(res.status).not.toBe(403);
      }
    },
  );
});
