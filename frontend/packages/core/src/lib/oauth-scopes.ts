// The OAuth scopes of the hosted MCP server, shared by the authorization server
// (ui) and the MCP server (mcp). The Python backend keeps its own copies
// (OAUTH_READ_SCOPE and OAUTH_WRITE_SCOPE in backend/rest/routers/public/oauth_access.py),
// since it cannot import this file.

/** Read access to the traces, sessions, findings and other data of one project. */
export const MCP_READ_SCOPE = "mcp:read";

/**
 * Lets an assistant make the few changes the MCP server offers in one project, as
 * the user it acts for; it also reads. Granted only when the user turns on
 * "Allow changes" on the consent page.
 */
export const MCP_WRITE_SCOPE = "mcp:write";

/** Lets an assistant refresh its tokens instead of sending the user back through sign-in. Grants no data access. */
export const OFFLINE_ACCESS_SCOPE = "offline_access";

/**
 * Read access, in this order: what a sign-in that names no scope is given, and
 * what assistants registered with before write access.
 */
export const MCP_OAUTH_SCOPES = [MCP_READ_SCOPE, OFFLINE_ACCESS_SCOPE];

/** Every scope an assistant may ask for and be granted, as metadata lists them. */
export const MCP_GRANTABLE_SCOPES = [MCP_READ_SCOPE, MCP_WRITE_SCOPE, OFFLINE_ACCESS_SCOPE];
