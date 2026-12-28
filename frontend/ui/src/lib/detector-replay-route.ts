import { NextResponse, type NextRequest } from "next/server";
import type { z } from "zod";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import { readJsonLimited } from "@/lib/read-json-limited";

/** Authenticate before reading a bounded internal envelope. Never forward a user's credential. */
export async function parseDetectorReplayRequest<S extends z.ZodType>(
  request: NextRequest,
  schema: S,
) {
  if (!verifyInternalSecret(request)) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    } as const;
  }
  const read = await readJsonLimited(request, 16_384);
  if (!read.ok)
    return {
      ok: false,
      response: NextResponse.json({ error: read.error }, { status: read.status }),
    } as const;
  const parsed = schema.safeParse(read.value);
  if (!parsed.success) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Invalid replay request" }, { status: 400 }),
    } as const;
  }
  return { ok: true, data: parsed.data } as const;
}
