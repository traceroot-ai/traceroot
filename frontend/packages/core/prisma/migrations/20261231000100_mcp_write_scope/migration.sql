BEGIN;
SET LOCAL lock_timeout = '5s';

-- Let assistants ask for write access (mcp:write, "Allow changes" on the
-- consent page). The OAuth provider reads the scopes it allows from two places
-- in the database, both written with mcp:read and offline_access only: the MCP
-- resource row, which caps every token's scope and is never updated from config,
-- and each assistant's registration, which caps what it may ask for and keeps
-- the scopes it registered with (one made from a metadata document is rewritten
-- only when the document is fetched again). Add mcp:write wherever mcp:read is
-- allowed. Matches on scopes, not on the resource's URL, which differs per
-- environment. Idempotent: a row that already has mcp:write is left alone.
UPDATE "oauth_resources"
SET "allowed_scopes" = array_append("allowed_scopes", 'mcp:write')
WHERE 'mcp:read' = ANY("allowed_scopes") AND NOT ('mcp:write' = ANY("allowed_scopes"));

UPDATE "oauth_clients"
SET "scopes" = array_append("scopes", 'mcp:write')
WHERE 'mcp:read' = ANY("scopes") AND NOT ('mcp:write' = ANY("scopes"));

COMMIT;
