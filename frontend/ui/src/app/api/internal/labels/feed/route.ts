import { Prisma, prisma } from "@traceroot/core";
import { z } from "zod";
import { errorResponse, successResponse, verifyInternalSecret } from "@/lib/auth-helpers";
import { labelTargetIdSchema } from "@/lib/labels";

// The public gateway asks for at most twice its own 500-row page cap.
const MAX_PAGE_SIZE = 1000;
const MAX_REQUESTED_TRACE_IDS = 100;
const MAX_ID_LENGTH = 128;
const MAX_VALUE_LENGTH = 100;
// create_time is stamped when the write's transaction starts, before it commits, and an
// interactive Prisma transaction may run for 5 s by default; a wider margin keeps a cursor
// from passing a row that has not committed yet.
const HOLDBACK_SECONDS = 30;
// A constant, so it is spliced in as SQL text rather than bound as a parameter.
const HOLDBACK_INTERVAL = Prisma.raw(`interval '${HOLDBACK_SECONDS} seconds'`);

// Lengths count code points, as the public gateway's own checks do, so both sides refuse
// the same input. No trimming: label names are stored trimmed and matched exactly.
function exactText(max: number) {
  return z
    .string()
    .min(1)
    .refine((text) => [...text].length <= max);
}

// Postgres `timestamp(6)` text in UTC, e.g. 2026-12-15T10:00:00.123456. Keeping the
// microseconds as text is what makes the keyset exact: a JS Date stops at milliseconds.
const timestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/)
  .refine((value) => !Number.isNaN(Date.parse(`${value}Z`)));

const feedSchema = z
  .strictObject({
    projectId: labelTargetIdSchema,
    traceIds: z.array(exactText(MAX_ID_LENGTH)).max(MAX_REQUESTED_TRACE_IDS),
    value: exactText(MAX_VALUE_LENGTH).optional(),
    createdAfter: timestampSchema.optional(),
    createdBefore: timestampSchema.optional(),
    afterTime: timestampSchema.optional(),
    afterId: exactText(MAX_ID_LENGTH).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE),
  })
  .refine((query) => (query.afterTime === undefined) === (query.afterId === undefined));

type FeedRow = {
  id: string;
  traceId: string;
  spanId: string;
  value: string;
  source: string;
  createTime: string;
};

/**
 * A keyset page of the project's label assignments, oldest first by (create_time, id).
 *
 * The public gateway checks each row's trace against ClickHouse before it is served.
 */
export async function GET(request: Request) {
  if (!verifyInternalSecret(request)) return errorResponse("Unauthorized", 401);

  const { searchParams } = new URL(request.url);
  const query = feedSchema.safeParse({
    projectId: searchParams.get("projectId"),
    traceIds: searchParams.getAll("traceId"),
    value: searchParams.get("value") ?? undefined,
    createdAfter: searchParams.get("createdAfter") ?? undefined,
    createdBefore: searchParams.get("createdBefore") ?? undefined,
    afterTime: searchParams.get("afterTime") ?? undefined,
    afterId: searchParams.get("afterId") ?? undefined,
    limit: searchParams.get("limit"),
  });
  if (!query.success) return errorResponse("Invalid label feed request", 400);

  const { projectId, traceIds, value, createdAfter, createdBefore, afterTime, afterId, limit } =
    query.data;
  const conditions = [
    Prisma.sql`project_id = ${projectId}`,
    Prisma.sql`create_time < (now() AT TIME ZONE 'UTC') - ${HOLDBACK_INTERVAL}`,
  ];
  if (traceIds.length) conditions.push(Prisma.sql`trace_id IN (${Prisma.join(traceIds)})`);
  if (value !== undefined) conditions.push(Prisma.sql`value = ${value}`);
  if (createdAfter !== undefined) {
    conditions.push(Prisma.sql`create_time >= ${createdAfter}::timestamp`);
  }
  if (createdBefore !== undefined) {
    conditions.push(Prisma.sql`create_time < ${createdBefore}::timestamp`);
  }
  if (afterTime !== undefined && afterId !== undefined) {
    conditions.push(Prisma.sql`(create_time, id) > (${afterTime}::timestamp, ${afterId})`);
  }

  // One extra row says whether the scan is exhausted without a second query.
  const rows = await prisma.$queryRaw<FeedRow[]>`
    SELECT
      id,
      trace_id AS "traceId",
      span_id AS "spanId",
      value,
      source::text AS source,
      to_char(create_time, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS "createTime"
    FROM labels
    WHERE ${Prisma.join(conditions, " AND ")}
    ORDER BY create_time, id
    LIMIT ${limit + 1}
  `;
  return successResponse({ labels: rows.slice(0, limit), hasMore: rows.length > limit });
}
