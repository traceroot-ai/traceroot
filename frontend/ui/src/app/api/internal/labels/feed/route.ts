import { Prisma, prisma } from "@traceroot/core";
import { z } from "zod";
import { errorResponse, successResponse, verifyInternalSecret } from "@/lib/auth-helpers";
import {
  MAX_LABEL_LENGTH,
  MAX_LABEL_TARGET_ID_LENGTH,
  MAX_LABEL_TRACE_IDS,
  labelTargetIdSchema,
} from "@/lib/labels";

const MAX_PAGE_SIZE = 500;
// Hold back recent rows so keyset cursors do not skip uncommitted transactions.
const HOLDBACK_SECONDS = 30;
const HOLDBACK_INTERVAL = Prisma.raw(`interval '${HOLDBACK_SECONDS} seconds'`);

// Count Unicode code points to match the Python gateway; no trimming.
function exactText(max: number) {
  return z
    .string()
    .min(1)
    .refine((text) => [...text].length <= max);
}

// UTC timestamp(6) text preserves microsecond precision for exact keyset paging.
const timestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/)
  .refine((value) => {
    if (value.startsWith("0000-")) return false;
    const ms = Date.parse(`${value}Z`);
    return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(value.slice(0, 23));
  });

const feedSchema = z
  .strictObject({
    projectId: labelTargetIdSchema,
    traceIds: z.array(exactText(MAX_LABEL_TARGET_ID_LENGTH)).max(MAX_LABEL_TRACE_IDS),
    value: exactText(MAX_LABEL_LENGTH).optional(),
    createdAfter: timestampSchema.optional(),
    createdBefore: timestampSchema.optional(),
    afterTime: timestampSchema.optional(),
    afterId: exactText(MAX_LABEL_TARGET_ID_LENGTH).optional(),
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

/** Return a keyset page of project label assignments ordered by (create_time, id). */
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
