BEGIN;
SET LOCAL lock_timeout = '5s';

-- Repeat 20261222000100_mcp_write_scope before the MCP server asks for
-- mcp:write. That migration runs before the release with write access starts,
-- but pods still on the release before it keep serving until the rollout ends,
-- and again after a rollback to it: an assistant one of them registers, or whose
-- metadata document it fetches again, gets mcp:read and offline_access only. The
-- provider refuses a request for a scope the registration lacks, so once the
-- challenge asks for mcp:write that assistant could not connect at all. Same
-- statements, so idempotent: a row that already has mcp:write is left alone.
UPDATE "oauth_resources"
SET "allowed_scopes" = array_append("allowed_scopes", 'mcp:write')
WHERE 'mcp:read' = ANY("allowed_scopes") AND NOT ('mcp:write' = ANY("allowed_scopes"));

UPDATE "oauth_clients"
SET "scopes" = array_append("scopes", 'mcp:write')
WHERE 'mcp:read' = ANY("scopes") AND NOT ('mcp:write' = ANY("scopes"));

COMMIT;
