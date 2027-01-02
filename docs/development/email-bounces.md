# Permanent bounces in product mail

A verified [Resend bounce](https://resend.com/docs/webhooks/emails/bounced) with type `Permanent` stops the welcome, onboarding follow-ups and newsletter enrollment for the exact recipient. The production handler also removes that address from the configured newsletter segment. Other broadcasts and mail already handed to the provider are outside this control.

Delivery failures and subscription preferences are separate. The handler never changes a contact's global subscription, a Topic, the user's unsubscribe choice or a manual pause. Verification and password reset requests keep their normal delivery path. A corrected email address is evaluated independently. The block uses an HMAC of the trimmed, lowercased address and preserves plus tags.

## Enable one cloud environment at a time

1. Apply the Prisma migrations before updating the web service and the newsletter import job. The new table starts empty. It does not import past bounces. Use the same `TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET` list on the web service and newsletter jobs. A separate key derived for bounce lookups keeps these identifiers independent of unsubscribe tokens. When rotating, prepend the new secret and retain previous keys. Removing an old key makes its blocks and recipient snapshots unreadable.
2. Resend sends events for the whole account. Keep shared-account events out of staging and use signed test fixtures there. For live delivery register `POST /api/email/resend` on the environment's own HTTPS host for `email.bounced` events. Store that endpoint's [signing secret](https://resend.com/docs/webhooks/verify-webhooks-requests) as `RESEND_WEBHOOK_SECRET` on the web service. Keep staging and production secrets separate. The endpoint is disabled without the secret or a recognized `TRACEROOT_CLOUD_ENV`.
3. Test staging with approved internal aliases. Check that a signed permanent event blocks only the intended alias, a replay creates no duplicate, a temporary failure leaves the control eligible and the subscription history is unchanged. Staging does not remove contacts from production's segment.
4. Before enabling production, verify `RESEND_NEWSLETTER_SEGMENT_ID`, `RESEND_PRODUCT_TOPIC_ID` and the API key's access to read broadcasts and remove segment members. Set `TRACEROOT_CLOUD_ENV=production` and an ISO signup cutoff in `NEWSLETTER_START_AT` for both scheduled enrollment and `newsletter-import.ts --apply`. Scheduled enrollment also needs `NEWSLETTER_SEGMENT_ENABLED=true`. Neither enrollment nor its cutoff controls bounce cleanup. Staging never removes newsletter memberships. Use a separate release for production.

A follow-up dry run without the product signing key still counts due emails. Its report sets `hardBounceCheckSkipped: true` because the counts may include blocked addresses. Live product mail requires the key.

## Diagnose a delivery

The send ledger records the recipient hash alongside the provider ID. A later account edit cannot redirect a bounce. For older sends without a snapshot, exactly one completed local product send must match the provider ID. The signed event supplies the original recipient even if the account has changed. Treat these identifiers as personal data.

Use `product_email_bounces.provider_id` to find the first bounced email in Resend and inspect its SMTP response. Replays and later failures keep the original email ID. The webhook delivery ID identifies a separate event.

During a pending segment removal the queue also holds the original address. A confirmed removal clears it. The scheduled tick claims due production removals even with enrollment off or the signup cutoff unset. A crash releases the claim after 30 seconds. Transient failures back off with jitter and respect Retry-After up to one day. Cleanup shares ten slots and twenty seconds with enrollment, using at most half when both are enabled. Imports never drain the queue.

Set `NEWSLETTER_REMOVALS_PAUSED=true` to pause provider deletes. Newsletter dry run also pauses them. The signed webhook still records the delivery block and target. A missing key or topic, staging override or changed segment stops deletes. Monitor the pending count and oldest age. Investigate configuration warnings immediately and any backlog older than one hour before broadcasting.

A null next attempt on a pending row requires review. Verify the original segment against the first event, including legacy rows with no saved target. For ambiguous responses such as HTTP 404, confirm membership with the mail owner. Only clear pending fields for confirmed absence, otherwise restore the verified original target and schedule another attempt under the current version. Keep the suppression record. Restrict access to pending addresses and never log them.

Product mail must match a local send ID and recipient. Verification emails carry the deployment tag. Broadcasts must match the configured production segment and, when present, the product Topic. A valid but unrelated event gets a 204. Missing or invalid signatures and ambiguous recipients get a 400. A 503 asks Resend to [retry](https://resend.com/docs/webhooks/retries-and-replays) after an in-flight send, a database failure or a provider error. Check failed deliveries in Resend and replay after recovery. The local block is committed before segment removal.

Run the end-to-end fixture with a disposable migrated Postgres database from `frontend/ui`.

```sh
TEST_DATABASE_URL="$TEST_DB" pnpm exec vitest run src/lib/lifecycle/email-bounce.db.test.ts
EMAIL_PREFERENCE_TEST_DATABASE_URL="$TEST_DB" pnpm exec vitest run src/lib/lifecycle/email-preference.db.test.ts
```

Both fixtures use synthetic users and simulated provider responses.
