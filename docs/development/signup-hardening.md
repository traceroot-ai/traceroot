# Signup abuse hardening

## Before the signup changes

`POST /api/auth/sign-up/email` (better-auth, mounted at `app/api/auth/[...all]`) originally accepted any
syntactically valid address and immediately signed the user in.

- **No domain check.** Only format is validated, so reserved domains (`example.com`, `*.test`) and
  disposable inboxes pass.
- **No email verification.** `emailAndPassword` sets only `minPasswordLength`; the account is live
  before anyone proves they own the address.
- **Side effects on every signup.** `user.create.after` sends a welcome email and a Slack notice for
  every account, fake ones included. Mail to reserved or dead domains bounces and erodes sender
  reputation for real customers.
- **Weak throttling.** The library default for `/sign-up/*` is 3 requests per 10 s per IP, held in
  per-replica memory: N replicas means N budgets, and a restart clears them.
- **No bot friction.** No CAPTCHA, and the edge WAF does not cover email signup.

## Scope

- **Primary: application level.** Ships with the web image, applies to every deployment, and is the
  only layer that can reason about the email address itself.
- **Secondary: edge WAF** (`traceroot-infra`). Per-address throttling at the edge is a useful
  backstop against volumetric abuse, but it is a separate change in that repo and is not part of
  this stack.
- **Out of scope:** `traceroot-k8s`, `traceroot-terraform-aws`.

## Changes

Each change is a small module wired into `lib/auth.ts`, shipped as its own PR, each stacked on the
previous one. Following standard practice for self-serve signup: reject undeliverable addresses
up front, require proof of inbox ownership, throttle per client, and add bot friction last.

| PR | Change | Module | Notes |
| --- | --- | --- | --- |
| 1 | Reject reserved and disposable domains | `lib/signup/email-policy.ts` | Pure function; enforced server-side in `databaseHooks.user.create.before`, mirrored in the sign-up form schema for a clear inline error. Covers email signup and OAuth. Staff-created accounts are exempt. |
| 2 | Require email verification | `lib/signup/verification-email.ts` | `requireEmailVerification` when transactional mail is configured, so deployments without mail keep working. Google sign-ups are already verified by the provider (its `email_verified` claim), so they are announced at creation as today. For email sign-ups the welcome email and Slack notice move to `afterEmailVerification`. The migration marks existing password accounts and legacy users without linked providers as verified, except for `@traceroot.ai`. Existing sessions are unchanged. |
| 3 | Shared verification limits | `lib/signup/verification-limit.ts` | Cloud web replicas share a send budget when `SIGNUP_GUARD_REDIS_URL` is set. Registration and manual resend share a 60-second cooldown and a maximum of three sends per address per rolling hour. Each client IP may request up to ten distinct addresses per rolling hour. Unresolved origins share a separate budget. |

### Cloud configuration

Leave `SIGNUP_TRUST_INGRESS` unset unless web accepts requests only from
a trusted edge that overwrites client-supplied X-Forwarded-For. Without this
guarantee even single values use the shared unresolved budget, which can
throttle unrelated clients. Verify direct requests are blocked, configure
`AUTH_TRUSTED_PROXY_CIDRS` for any additional trusted hops and test with
two clients before setting `SIGNUP_TRUST_INGRESS=true`. Set
`SIGNUP_GUARD_REDIS_URL` on each web replica to the same environment-local Redis.
If Redis is unavailable, verification requests fail with HTTP 503 or the pending send
is skipped if it cannot reserve a slot. The guard does not gate ordinary sign-in.

## Sequencing

```
main ← design (this doc) ← PR1 domain policy ← PR2 verification ← PR3 rate limit ← PR4 captcha
```

Ordering follows value and risk: PR1 is a pure, well-contained check; PR2 changes the signup flow
and needs PR1 so fake domains never receive verification mail; PR3 is infrastructure-adjacent;
PR4 adds a third-party dependency and is optional.

### Optional Turnstile challenge

To enable Turnstile, set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` together
for the hostname in `BETTER_AUTH_URL`. Cloud startup fails if either key is set
without the other or if the Redis URL is missing. Leave both keys empty to run
the limits alone. Checks require the configured hostname and `verify_email` action
on signup and manual resend. Sign-in and social login do not require a challenge.

## Integration deltas for email verification

| Area | Behavior after integrating the current signup flow |
| --- | --- |
| Domain policy | Keep the Cloud-only email policy from PR 1. Verification depends on the mail configuration. |
| Verification mail | Schedule delivery after sign-up commits and send after the response. This keeps slow mail requests out of the transaction and avoids sending links for rolled-back accounts. With shared limits enabled, an unverified sign-in prompts the user to request a link manually. Without them, sign-in still triggers a fresh link. |
| Verification sender | Use the password reset sender from `TRACEROOT_SMTP_MAIL_FROM` for the initial link and resends. Fall back to `TRACEROOT_UPDATES_EMAIL_FROM` if it is the only sender. Omit the product Reply-To so account mail does not direct replies to the product team. |
| Existing accounts | Preserve the verification state of accounts that only use third-party providers. AgentID does not verify email ownership, and workspace invitations depend on that distinction. |
| Signup events | Keep demo membership, analytics and the signed webhook at account creation so the webhook retains campaign attribution. Only resume deferred contact creation, welcome scheduling and Slack notifications for recent password accounts. An AgentID-only user can verify a mailbox without signing up by email. |
| Return path | Both the original link and a resend preserve the validated destination for invitations, CLI device login and assistant authorization. |

## Testing

- Set `TEST_SIGNUP_REDIS_SOCKET` to an isolated, disposable Redis Unix socket for
  the verification tests. They advance delivery windows by changing test entries.
  Check delivery counts separately from HTTP status. A throttled resend can return
  HTTP 200 without sending another email.
- Playwright e2e (`frontend/ui/e2e/signup-hardening.spec.ts`): set `TRACEROOT_CLOUD_ENV=staging`
  locally to exercise the domain policy. Enable `E2E_EMAIL_VERIFICATION=1` with a dummy Resend key
  and sender to check that signup issues no session and the verification link completes sign-in.
  Keep product email, Slack and the signup webhook disabled.

### Optional mailbox screening

Keep `SIGNUP_MAILBOX_SCREENING_ENABLED` off pending auth and privacy review.
A later password sign-in can distinguish a missing account from an unverified
one. Set the flag to `true` only for isolated evaluation. Supplying the provider
key alone never enables screening.

Stock Compose and the mail-only staging flag do not activate cloud authentication
or screening. Leave screening disabled until privacy, timing and staging isolation
have been checked. Cloud web requires transactional verification mail, Redis,
both challenge keys and `SIGNUP_ZEROBOUNCE_API_KEY`. Only high-risk requests
go to the US validation service in production. An unresolved origin counts as
high risk. Conflicting mail and cloud modes disable screening. On cloud staging,
configure the staging delivery policy and an isolated provider team first. Only
exact internal aliases listed in `TRACEROOT_STAGING_EMAIL_ALLOWLIST` are screened.

A matching missing mailbox receives the usual pending response without creating
a user or dispatching mail. Pending signup returns a null token without a user.
Unknown outcomes proceed under the normal limits. The vendor deadline is 750 ms
and the public minimum response time is 1.5 seconds. Recheck both against actual
service latency before activation. Use a coordinated cutover with screening off
for ten minutes to expire old cache entries. The shared credit key stays unchanged.
