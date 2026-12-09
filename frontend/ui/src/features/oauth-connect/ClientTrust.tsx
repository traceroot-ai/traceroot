import { isKnownAssistant, type OAuthClientDisplay } from "@/lib/oauth/client-display";

// Who published the assistant, on the connect screens. A client that
// identifies itself by a metadata document was published by whoever controls
// that host, so the host is named under the card title; any public HTTPS host
// can do that, so only a known assistant's host goes without a warning. A
// self-registered client sent its name in an unauthenticated request, so
// nothing vouches for it and the card says so in the app's warning banner. When
// such a client can only be signed in to on this computer (loopback redirects
// only), a remote site cannot receive the sign-in, so the same fact is said as
// a plain note.

export function ClientVerifiedBy({ client }: { client: OAuthClientDisplay | null }) {
  if (!client?.verifiedHost) return null;
  return (
    <p className="text-[12px] text-muted-foreground">
      Published by <span className="font-medium text-foreground">{client.verifiedHost}</span>
    </p>
  );
}

export function UnverifiedClientNotice({ client }: { client: OAuthClientDisplay | null }) {
  if (!client || isKnownAssistant(client)) return null;
  if (client.verifiedHost) {
    return (
      <p
        role="alert"
        className="border border-warning-border bg-warning-soft p-2 text-[12px] text-warning"
      >
        <span className="font-medium">Unrecognized application.</span> &ldquo;{client.name}
        &rdquo; is published by {client.verifiedHost}, which traceroot doesn&apos;t recognize as an
        assistant. Only continue if you started this connection from an assistant you trust.
      </p>
    );
  }
  if (client.localOnly) {
    return (
      <p
        role="note"
        className="border border-border bg-muted p-2 text-[12px] text-muted-foreground"
      >
        <span className="font-medium text-foreground">An app on your computer.</span> &ldquo;
        {client.name}&rdquo; registered itself, so traceroot can&apos;t confirm who made it, and it
        can only finish this sign-in on this computer. Only continue if you started this connection
        from a tool you trust.
      </p>
    );
  }
  return (
    <p
      role="alert"
      className="border border-warning-border bg-warning-soft p-2 text-[12px] text-warning"
    >
      <span className="font-medium">Unverified application.</span> &ldquo;{client.name}&rdquo;
      registered itself, so traceroot can&apos;t confirm who made it. Only continue if you started
      this connection from an assistant you trust.
    </p>
  );
}

// Both trust lines under a sign-in or sign-up header, when the page is
// connecting an assistant.
export function ConnectingAssistant({ client }: { client: OAuthClientDisplay | null }) {
  if (!client) return null;
  return (
    <div className="mb-5 space-y-2">
      <ClientVerifiedBy client={client} />
      <UnverifiedClientNotice client={client} />
    </div>
  );
}
