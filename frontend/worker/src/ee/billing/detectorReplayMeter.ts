import { prisma } from "@traceroot/core";

export interface ReplayMeter {
  known: number;
  reserved: number;
  cost: number;
  inputTokens: number;
  outputTokens: number;
  unpriced: number;
  byModel: Array<{
    model: string | null;
    provider: string | null;
    isByok: false;
    _count: { id: number };
    _sum: { inputTokens: number; outputTokens: number; cost: number };
  }>;
}

/** One SQL snapshot supplies both count and cost; evidence deletion cannot change either. */
export async function meterDetectorReplays(
  workspaceId: string,
  start: Date,
  end: Date,
): Promise<ReplayMeter> {
  const rows = await prisma.$queryRaw<
    Array<{
      model: string | null;
      provider: string | null;
      state: string;
      completed: boolean;
      usedInference: boolean | null;
      quantity: bigint;
      cost: unknown;
      inputTokens: bigint;
      outputTokens: bigint;
      priced: bigint;
    }>
  >`SELECT model, provider, state, completed, used_inference AS "usedInference",
      COUNT(*) AS quantity, COALESCE(SUM(cost),0) AS cost,
      COALESCE(SUM(input_tokens),0) AS "inputTokens", COALESCE(SUM(output_tokens),0) AS "outputTokens",
      COUNT(cost) AS priced
    FROM detector_replay_usage
    WHERE workspace_id = ${workspaceId} AND accounted_at >= ${start} AND accounted_at < ${end}
    GROUP BY model, provider, state, completed, used_inference`;
  const result: ReplayMeter = {
    known: 0,
    reserved: 0,
    cost: 0,
    inputTokens: 0,
    outputTokens: 0,
    unpriced: 0,
    byModel: [],
  };
  const models = new Map<string, ReplayMeter["byModel"][number]>();
  for (const row of rows) {
    const quantity = Number(row.quantity);
    if (row.state === "reserved" || row.state === "unknown") result.reserved += quantity;
    if (row.state !== "known" || (!row.completed && !row.usedInference)) continue;
    result.known += quantity;
    result.cost += Number(row.cost);
    result.inputTokens += Number(row.inputTokens);
    result.outputTokens += Number(row.outputTokens);
    result.unpriced += quantity - Number(row.priced);
    const key = JSON.stringify([row.model, row.provider]);
    const entry = models.get(key) ?? {
      model: row.model,
      provider: row.provider,
      isByok: false as const,
      _count: { id: 0 },
      _sum: { inputTokens: 0, outputTokens: 0, cost: 0 },
    };
    entry._count.id += quantity;
    entry._sum.inputTokens += Number(row.inputTokens);
    entry._sum.outputTokens += Number(row.outputTokens);
    entry._sum.cost += Number(row.cost);
    models.set(key, entry);
  }
  result.byModel = [...models.values()];
  return result;
}
