import type { CimdOptions } from "@better-auth/cimd";
import { pinnedMetadataFetch } from "@/lib/oauth/pinned-fetch";

type FetchResource = CimdOptions["fetchClientMetadataResource"];

// Documents that may be registered as a public client (no signature at the token
// endpoint) although they declare private_key_jwt. Their assistant sends
// unsigned token requests in practice, and the provider holds a client to the
// one method it is registered for, so every exchange is refused. Limited to
// these URLs; any other document keeps the method it declares.
//
// ChatGPT serves one document per connector (/oauth/<id>/client.json), used
// unsigned, and a shared one (/oauth/client.json) whose requests are signed.
// Only the per-connector form is listed: registering the shared one as public
// would refuse its signed requests.
const UNSIGNED_CLIENT_DOCUMENTS = [
  { origin: "https://chatgpt.com", path: /^\/oauth\/[A-Za-z0-9_-]+\/client\.json$/ },
];

export function isUnsignedClientDocument(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return UNSIGNED_CLIENT_DOCUMENTS.some(
    ({ origin, path }) => parsed.origin === origin && path.test(parsed.pathname),
  );
}

// The plugin reads at most 5 KB of a document; a larger one is left for it to refuse.
const MAX_DOCUMENT_BYTES = 5120;

// Read a body as text, giving up once it passes the limit, so a response with
// no (or a wrong) content-length is never held in memory whole.
async function readCapped(response: Response, limit: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      // Not awaited: on a cloned body this settles only once the other copy is
      // cancelled too, and that copy is handed on to the caller.
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  // TextDecoder drops a leading byte order mark, as Response.json() does.
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Wrap the transport so a listed document that declares private_key_jwt and
 * also lists "none" in token_endpoint_auth_methods_supported reaches the plugin
 * declaring "none". The client is then a public one: the provider requires PKCE
 * for it and refuses a client_assertion. Everything else passes through
 * untouched: other hosts, the jwks_uri (its body has no client_id equal to its
 * URL), a document that lists no "none", and any response that is not a 200.
 */
export function asUnsignedClient(fetchResource: FetchResource): FetchResource {
  return async (input, init) => {
    const response = await fetchResource(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (!isUnsignedClientDocument(url) || response.status !== 200 || response.redirected) {
      return response;
    }
    const declaredBytes = Number.parseInt(response.headers.get("content-length") ?? "", 10);
    if (declaredBytes > MAX_DOCUMENT_BYTES) return response;

    let document: unknown;
    try {
      const text = await readCapped(response.clone(), MAX_DOCUMENT_BYTES);
      if (text === null) return response;
      document = JSON.parse(text);
    } catch {
      return response;
    }
    if (typeof document !== "object" || document === null) return response;
    const metadata = document as Record<string, unknown>;
    const supported = metadata.token_endpoint_auth_methods_supported;
    if (
      metadata.client_id !== url ||
      metadata.token_endpoint_auth_method !== "private_key_jwt" ||
      !Array.isArray(supported) ||
      !supported.includes("none")
    ) {
      return response;
    }

    // The body changes, so the headers that describe the original bytes go.
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(JSON.stringify({ ...metadata, token_endpoint_auth_method: "none" }), {
      status: response.status,
      headers,
    });
  };
}

// Options for better-auth's cimd plugin, which lets an assistant identify itself
// by the URL of a JSON document describing it (its name and redirect URIs)
// instead of registering first. Assistants that support it use it in preference
// to dynamic registration, so one client row serves all of their users.
//
// Policy: any public HTTPS host may serve a document, not an allowlist. A new
// assistant should not need a release to connect, and a document grants nothing
// on its own: the client it creates is clamped to the same scopes and resource
// as a dynamically registered one (mcpOAuthProviderOptions), and every
// authorization still goes through sign-in, the project picker and consent.
//
// The plugin refuses document URLs on private, loopback or reserved hosts, a
// document whose client_id is not its own URL, and symmetric client secrets. The
// transport (pinned-fetch.ts) resolves the host once, refuses any private answer,
// pins the address for the connection, follows no redirects and accepts up to
// 64 KiB of response headers; the plugin caps a fetch at 5 s and 5 KB. The same
// transport fetches a document's jwks_uri, which is how a private_key_jwt client
// is authenticated.
//
// unsignedClients (MCP_OAUTH_UNSIGNED_CLIENTS, off by default) turns on
// asUnsignedClient below for the documents it lists.
export function mcpCimdOptions(
  fetchResource: FetchResource = pinnedMetadataFetch(),
  { unsignedClients = false }: { unsignedClients?: boolean } = {},
) {
  return {
    fetchClientMetadataResource: unsignedClients ? asUnsignedClient(fetchResource) : fetchResource,
    // Requires client_name and redirect_uris, as the MCP authorization spec does.
    metadataProfile: "mcp-2026-07-28",
    // The plugin's default minus client_uri: an assistant's homepage may live on
    // another origin than its documents (Paradev serves them from api.paradev.com
    // and names https://paradev.com). We never render or link client_uri.
    originBoundFields: ["post_logout_redirect_uris"],
    // A new client row is only written after a fetch, so the fetch budget is
    // also the budget for creating clients. Tighter than the plugin's defaults:
    // a known assistant's document is cached for an hour, so real traffic is a
    // few fetches an hour per assistant. Per-instance memory, so a coarse bound
    // like the rate limits in auth.ts.
    metadataFetchPolicy: {
      maximumFetchesPerMinute: 60,
      maximumFetchesPerOriginPerMinute: 10,
    },
  } satisfies CimdOptions;
}
