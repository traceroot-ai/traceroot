import type { Prisma } from "@prisma/client";

/**
 * The detectors a user manages: every detector but the Loops' hidden ones. The
 * Python REST reader (backend/rest/services/detector_reader.py) filters the same.
 */
export const USER_DETECTOR_WHERE = { owner: "user" } satisfies Prisma.DetectorWhereInput;
