import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { projectEnvelopeShape, serviceErrorResponse } from "@/lib/internal-write-route";
import { parseDetectorReplayRequest } from "@/lib/detector-replay-route";
import { readDetectorReplay } from "@/lib/write-services/detector-replays";

const schema = z
  .object({
    ...projectEnvelopeShape,
    replayId: z.string().min(1).max(128),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(128).nullable().optional(),
  })
  .strict();

export async function POST(request: NextRequest) {
  const parsed = await parseDetectorReplayRequest(request, schema);
  if (!parsed.ok) return parsed.response;
  const result = await readDetectorReplay(parsed.data);
  return result.ok ? NextResponse.json(result.data) : serviceErrorResponse(result);
}
