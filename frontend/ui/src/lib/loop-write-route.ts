import type { NextRequest } from "next/server";
import type { z } from "zod";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import {
  parseInternalWrite,
  serviceErrorResponse,
  type ParsedInternalWrite,
} from "@/lib/internal-write-route";
import { LOOPS_DISABLED, isLoopsEnabled } from "@/lib/loops-enabled";

/** `parseInternalWrite` for the Loop routes: while Loops are off, a trusted caller gets a 404 whatever its body. */
export async function parseLoopWrite<S extends z.ZodType>(
  request: NextRequest,
  schema: S,
): Promise<ParsedInternalWrite<S>> {
  if (verifyInternalSecret(request) && !isLoopsEnabled()) {
    return { ok: false, response: serviceErrorResponse({ status: 404, error: LOOPS_DISABLED }) };
  }
  return parseInternalWrite(request, schema);
}
