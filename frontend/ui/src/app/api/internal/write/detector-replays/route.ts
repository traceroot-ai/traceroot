import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { projectEnvelopeShape, serviceErrorResponse } from "@/lib/internal-write-route";
import { parseDetectorReplayRequest } from "@/lib/detector-replay-route";
import { requestDetectorReplay } from "@/lib/write-services/detector-replays";

const schema = z
  .object({
    ...projectEnvelopeShape,
    detectorId: z.string().min(1).max(128),
    datasetVersionId: z.string().min(1).max(128),
    idempotencyKey: z.string().min(1).max(128),
  })
  .strict();

export async function POST(request: NextRequest) {
  const parsed = await parseDetectorReplayRequest(request, schema);
  if (!parsed.ok) return parsed.response;
  const result = await requestDetectorReplay(parsed.data);
  return result.ok ? NextResponse.json(result.data) : serviceErrorResponse(result);
}
