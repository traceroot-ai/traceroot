import { randomBytes } from "node:crypto";
import { normalizeCode } from "./offers.ts";

type Batch = {
  campaign: string;
  prefix: string;
  groups: number;
  expiresAt: Date;
  starter?: string;
  pro?: string;
};
type Pair = { groupId: string; starter: string; pro: string };

export function inventory(batch: Batch, seed?: Pair[]) {
  const { campaign, groups, expiresAt } = batch;
  const prefix = normalizeCode(batch.prefix);
  if (
    !Number.isInteger(groups) ||
    groups < 1 ||
    groups > 1000 ||
    (!batch.starter && !batch.pro) ||
    !Number.isFinite(+expiresAt)
  )
    throw new Error("Invalid batch");
  if (
    seed !== undefined &&
    (!Array.isArray(seed) ||
      seed.length !== 10 ||
      groups !== 10 ||
      !batch.starter ||
      !batch.pro ||
      +expiresAt !== Date.parse("2027-01-15T23:59:59-08:00"))
  )
    throw new Error("Invalid seed");
  const seen = new Set<string>();
  return Array.from({ length: groups }, (_, i) => {
    const ordinal = String(i + 1).padStart(2, "0");
    const slot = prefix + ":" + ordinal;
    const input = seed?.find((entry) => entry.groupId === ordinal);
    if (seed && !input) throw new Error("Missing pair");
    return (["starter", "pro"] as const).flatMap((plan) => {
      const stripeCouponId = batch[plan];
      if (!stripeCouponId) return [];
      const start = prefix + (plan === "starter" ? "-S-" : "-P-");
      const code = input ? input[plan] : start + randomBytes(16).toString("hex").toUpperCase();
      if (
        normalizeCode(code) !== code ||
        !code.startsWith(start) ||
        code.length <= start.length ||
        seen.has(code)
      )
        throw new Error("Invalid inventory");
      seen.add(code);
      return [
        {
          campaign,
          slot,
          code,
          plan,
          stripeCouponId,
          expiresAt,
          groupId: batch.starter && batch.pro ? (seed ? ordinal : slot) : null,
        },
      ];
    });
  }).flat();
}

export function week(date: string) {
  const gte = new Date(date + "T00:00:00.000Z");
  if (gte.toISOString().slice(0, 10) !== date) throw new Error("Invalid week");
  return { gte, lt: new Date(+gte + 7 * 86400000) };
}
