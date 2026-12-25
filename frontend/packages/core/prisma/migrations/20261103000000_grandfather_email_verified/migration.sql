BEGIN;
SET LOCAL lock_timeout = '5s';

-- Email/password sign-in now requires a verified address (when mail is
-- configured). Grandfather password accounts and legacy users without a
-- linked provider. Sessions are unaffected.
--
-- A provider-only account does not need a password to sign in. Keep its
-- verification state: AgentID does not prove mailbox ownership, and workspace
-- invitations rely on this flag when the user has no password identity.
--
-- @traceroot.ai addresses are left as they are. "Verified @traceroot.ai" is
-- what makes an account eligible for a staff role (api/support), so a
-- never-verified account on that domain must still prove the inbox; employees
-- get a fresh link on their next sign-in attempt.
UPDATE "users" AS u
SET "email_verified" = true
WHERE u."email_verified" = false
  AND lower(u."email") NOT LIKE '%@traceroot.ai'
  AND (
    NOT EXISTS (SELECT 1 FROM "accounts" a WHERE a."user_id" = u."id")
    OR EXISTS (
      SELECT 1 FROM "accounts" a
      WHERE a."user_id" = u."id" AND a."provider_id" = 'credential'
    )
  );

COMMIT;
