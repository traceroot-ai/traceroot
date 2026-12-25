// Run from packages/core with pnpm exec tsx scripts/promo-codes.ts.
// The target and --apply are explicit. Keep inventory out of argv and logs.
import { PrismaClient } from "@prisma/client";
import { parseArgs } from "node:util";
import { link, open, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { inventory, week } from "../src/ee/billing/inventory.ts";
import { getOffer } from "../src/ee/billing/offers.ts";
import { locked, release } from "../src/ee/billing/settlement.ts";
import { refresh } from "../src/ee/billing/redeem.ts";

const db = new PrismaClient({ log: [] });
const string = { type: "string" } as const;

async function readPairs(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 64000)
      throw new Error();
    const pairs = JSON.parse(await file.readFile("utf8"));
    if (!Array.isArray(pairs)) throw new Error();
    return pairs;
  } finally {
    await file.close();
  }
}

async function run() {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      campaign: string,
      target: string,
      prefix: string,
      groups: string,
      "expires-at": string,
      "starter-coupon-id": string,
      "pro-coupon-id": string,
      "input-file": string,
      "week-start": string,
      output: string,
      id: string,
      apply: { type: "boolean" },
    },
  });
  const [command] = positionals;
  const { campaign, apply, target, output } = v;
  const key = process.env.STRIPE_SECRET_KEY ?? "";
  if (
    !campaign?.trim() ||
    positionals.length !== 1 ||
    !target ||
    !["test", "live"].includes(target) ||
    (!key.startsWith("sk_" + target + "_") && !key.startsWith("rk_" + target + "_"))
  )
    throw new Error();
  const write = async (codes: string[]) => {
    if (!output) throw new Error();
    if (apply)
      await writeFile(output, codes.map((code) => code + "\n").join(""), {
        mode: 0o600,
        flag: "wx",
      });
    return codes.length;
  };
  if (command === "export") {
    if (!output) throw new Error();
    const range = week(v["week-start"] ?? "");
    const tmp = `${output}.tmp.${process.pid}`;
    let file = apply ? await open(tmp, "wx", 0o600) : undefined;
    let count = 0;
    let cursor: string | undefined;
    try {
      while (true) {
        const rows: { id: string; code: string }[] = await db.promoCode.findMany({
          take: 1000,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          where: { campaign, status: "redeemed", redeemedAt: range },
          select: { id: true, code: true },
          orderBy: [{ redeemedAt: "asc" }, { id: "asc" }],
        });
        if (file && rows.length) await file.writeFile(rows.map((row) => row.code + "\n").join(""));
        count += rows.length;
        if (rows.length < 1000) break;
        cursor = rows[rows.length - 1].id;
      }
      if (file) {
        await file.close();
        file = undefined;
        await link(tmp, output);
      }
      return count;
    } finally {
      await file?.close();
      if (apply) await unlink(tmp).catch(() => {});
    }
  }
  if (command === "revoke") {
    if (!v.id) throw new Error();
    const row = await db.promoCode.findUniqueOrThrow({ where: { campaign, id: v.id } });
    if (!apply || row.status !== "active") return 0;
    const pending = await locked(row, row.pendingWorkspaceId, async (tx, current) => {
      if (current.status !== "active") return current;
      return tx.promoCode.update({ where: { id: row.id }, data: { revokeRequested: true } });
    });
    await refresh(pending, true);
    return locked(pending, pending.pendingWorkspaceId, async (tx, current) => {
      if (current.pendingAttemptId) throw new Error();
      if (current.status === "active") await release(tx, current);
      return current.status === "redeemed" ? 0 : 1;
    });
  }
  if (command !== "seed" && command !== "generate") throw new Error();
  const seed = command === "seed" ? await readPairs(v["input-file"]!) : undefined;
  if (!seed && v["input-file"]) throw new Error();
  const rows = inventory(
    {
      campaign,
      prefix: v.prefix!,
      groups: seed ? 10 : Number(v.groups),
      expiresAt: new Date(v["expires-at"] ?? (seed ? "2027-01-15T23:59:59-08:00" : "")),
      starter: v["starter-coupon-id"],
      pro: v["pro-coupon-id"],
    },
    seed,
  );
  const prefix = rows[0].slot.split(":")[0] + ":";
  // Re-export an exact existing batch even after its coupon was retired.
  // If it disappears before the transaction, abort instead of minting replacements.
  const recovering = await db.promoCode.findFirst({
    where: { campaign, slot: rows[0].slot },
    select: { id: true },
  });
  if (!recovering)
    for (const plan of new Set(rows.map((row) => row.plan))) {
      const { stripeCouponId, expiresAt } = rows.find((row) => row.plan === plan)!;
      const { terms } = await getOffer(plan, stripeCouponId);
      if (
        +expiresAt <= Date.now() ||
        (seed && (terms.months !== 2 || terms.percent !== (plan === "starter" ? 100 : 20)))
      )
        throw new Error();
    }
  const codes = await db.$transaction(
    async (tx) => {
      const existing = await tx.promoCode.findMany({ where: { campaign } });
      const batch = existing.filter((row) => row.slot.startsWith(prefix));
      if (batch.length && batch.length !== rows.length) throw new Error();
      if (!batch.length) {
        if (recovering) throw new Error();
        if (
          existing.some((row) =>
            rows.some((next) => next.groupId !== null && next.groupId === row.groupId),
          )
        )
          throw new Error();
        if (apply) await tx.promoCode.createMany({ data: rows });
        return rows.map((row) => row.code);
      }
      return rows.map((next) => {
        const old = batch.find((row) => row.slot === next.slot && row.plan === next.plan);
        if (
          !old ||
          old.stripeCouponId !== next.stripeCouponId ||
          +old.expiresAt !== +next.expiresAt ||
          old.groupId !== next.groupId ||
          (seed && old.code !== next.code)
        )
          throw new Error();
        return old.code;
      });
    },
    { isolationLevel: "Serializable" },
  );
  return output ? write(codes) : codes.length;
}

run()
  .then((count) => console.log("Rows checked:", count))
  .catch(() => {
    console.error(
      "Operation failed. Verify target, inventory, terms, pending payment and file permissions.",
    );
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
