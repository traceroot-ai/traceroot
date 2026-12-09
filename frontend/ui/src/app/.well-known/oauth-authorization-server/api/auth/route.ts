import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { NextResponse } from "next/server";
import { env } from "@/env";
import { auth } from "@/lib/auth";

// RFC 8414 authorization-server metadata for the issuer <app>/api/auth. Clients
// that learn the issuer from the MCP server's protected-resource metadata look
// for it here, with the issuer's path appended to the well-known prefix. Without
// MCP_RESOURCE_URL the provider is not registered, so there is no server to
// describe: 404.
export const GET = env.MCP_RESOURCE_URL
  ? oauthProviderAuthServerMetadata(auth)
  : () => NextResponse.json({ error: "Not found" }, { status: 404 });
