# Promo code operations

Run `pnpm exec tsx scripts/promo-codes.ts <command> --campaign <name> --target test` from the core package with the intended database, Stripe key and billing prices in the environment. Verify database and Stripe account selection independently. The target flag checks the Stripe key mode (`test` or `live`). Commands validate by default. Add `--apply` to write. Only authorized billing operators should have access.

- `generate` takes `--prefix`, `--groups`, `--expires-at` (ISO with offset) and one or both of `--starter-coupon-id` and `--pro-coupon-id`. Two coupons create pairs. Use a distinct prefix per batch and `--output` for a new private inventory file. A matching rerun recovers the stored codes, including retired ones. Never redistribute retired codes.
- `seed` takes the prefix, both coupon IDs and `--input-file`. Use an owner-only JSON file with ten objects in an array. Each object has a two-digit string `groupId` from 01 through 10 and uppercase `starter` and `pro` strings beginning with the prefix followed by `-S-` and `-P-` respectively. This import validates the original January deadline and two monthly discounts.
- `revoke --id <row-uuid>` targets one row. A pending payment may require reconciliation before this succeeds. Retry after the payment resolves.
- `export --week-start YYYY-MM-DD --output <path>` writes only redeemed codes for seven days from midnight UTC. Output files must be new. Store outside source control and delete after authorized use.
