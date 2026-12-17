// The OAuth scopes of the hosted MCP server, shared by the authorization server
// (ui) and the MCP server (mcp). The Python backend keeps its own copy of
// MCP_READ_SCOPE, since it cannot import this file.

/** Read access to the traces, sessions, findings and other data of one project. */
export const MCP_READ_SCOPE = "mcp:read";

/** Lets an assistant refresh its tokens instead of sending the user back through sign-in. Grants no data access. */
export const OFFLINE_ACCESS_SCOPE = "offline_access";

/** Every scope an assistant may ask for, in the order they are advertised. */
export const MCP_OAUTH_SCOPES = [MCP_READ_SCOPE, OFFLINE_ACCESS_SCOPE];
