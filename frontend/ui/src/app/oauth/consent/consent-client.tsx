"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { hasMinRole, Role } from "@traceroot/core";
import { MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "@traceroot/core/oauth-scopes";
import { authClient } from "@/lib/auth-client";
import { getProjectSelection, type ProjectSelection } from "@/lib/api/oauth";
import { AccountLine } from "@/components/account-line";
import { AuthError } from "@/components/auth/auth-layout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Logo } from "@/components/Logo";
import { ClientVerifiedBy, UnverifiedClientNotice } from "@/features/oauth-connect";
import {
  CONTINUE_PATH,
  describeRedirectTarget,
  workspaceSuffix,
  type OAuthClientDisplay,
} from "@/lib/oauth/client-display";

// What the mcp:read scope lets an assistant read in the chosen project.
const READABLE =
  "Traces and sessions, findings, signals, detectors, alerts, dashboards, datasets, evaluations and their runs, and SQL";

// What the mcp:write scope lets an assistant change in the chosen project: the
// MCP server's write tools (create_detector, create_widget, set_signal_status).
const CHANGEABLE = "Create detectors, add charts to dashboards, and resolve or reopen signals";

// The one thing an assistant can send out, through the MCP server's submit_feedback
// tool, and what goes with it, including the public issue it can prefill.
const FEEDBACK =
  "Send feedback you ask it to send to the traceroot team, with your name, email and project, if this server has feedback set up. " +
  "If you ask, it also prefills a public GitHub issue with the feedback, without your name, email or project, for you to submit yourself.";

// Step two: confirm. The page says who is asking (and who vouches for it), who
// is granting (the signed-in account), exactly what is granted (one project,
// read-only unless the user allows changes) and where the user is sent next.
// Allow completes the authorization and sends the user back to the assistant;
// Cancel tells the assistant it was refused.
export function ConsentClient({
  client,
  accountEmail,
  selection,
}: {
  client: OAuthClientDisplay | null;
  accountEmail: string | null;
  // The project chosen on the previous step, loaded with the page; null when none is.
  selection: ProjectSelection | null;
}) {
  const searchParams = useSearchParams();
  const returnTo = describeRedirectTarget(searchParams.get("redirect_uri"));

  const [pending, setPending] = useState<"allow" | "cancel" | "switch" | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [allowChanges, setAllowChanges] = useState(false);

  // The scopes the assistant asked for, from the provider's signed query. Changes
  // are offered only when it asked for them, and can be turned on only by a
  // member or admin of the project's workspace; the backend checks the role
  // again on every change.
  const requested = (searchParams.get("scope") ?? "").split(" ").filter(Boolean);
  const changesRequested = requested.includes(MCP_WRITE_SCOPE);
  const canAllowChanges = selection !== null && hasMinRole(selection.role, Role.MEMBER);
  const changing = changesRequested && canAllowChanges && allowChanges;
  // Allow always names what it grants, leaving mcp:write out while changes are
  // off: a consent that names no scope gets every requested scope, mcp:write
  // included.
  const granted = requested.filter((scope) => scope !== MCP_WRITE_SCOPE || changing);
  // A connection needs a scope that reaches project data. One that asked only to
  // make changes, with or without offline_access, can't connect while changes
  // are off: its token would reach nothing.
  const reachesData = granted.some(
    (scope) => scope === MCP_READ_SCOPE || scope === MCP_WRITE_SCOPE,
  );
  const cannotConnect = granted.length === 0 || (changesRequested && !reachesData);

  // Back through the authorization: it asks for the project again, and for the
  // account too when the user has signed out first.
  function restartHref() {
    return `${CONTINUE_PATH}?${searchParams.toString()}`;
  }

  async function decide(accept: boolean) {
    setPending(accept ? "allow" : "cancel");
    setError(null);
    try {
      // Allow grants the project chosen in this browser session now, which another
      // tab may have changed since this page loaded. Stop rather than grant a
      // project this page did not show.
      if (accept && (await getProjectSelection())?.projectId !== selection?.projectId) {
        setError("The project was changed in another tab. Reload this page to see it.");
        setPending(null);
        return;
      }
      const { data, error: consentError } = await authClient.oauth2.consent(
        accept ? { accept, scope: granted.join(" ") } : { accept },
      );
      if (consentError || !data?.url) throw new Error("consent failed");
      if (accept) setDone(true);
      window.location.href = data.url;
    } catch {
      setError("Something went wrong. Go back to the assistant and try connecting again.");
      setPending(null);
    }
  }

  // Signed in as the wrong account: sign out, then restart the same
  // authorization, which asks for an account again.
  async function switchAccount() {
    setPending("switch");
    setError(null);
    let cleared: boolean;
    try {
      const { error: signOutError } = await authClient.signOut();
      cleared = !signOutError;
    } catch {
      cleared = false;
    }
    if (!cleared) {
      setError("Could not sign out, so you are still signed in. Try again.");
      setPending(null);
      return;
    }
    window.location.href = restartHref();
  }

  const name = client?.name ?? "This application";
  const workspace = selection
    ? workspaceSuffix(selection.projectName, selection.workspaceName)
    : null;

  return (
    <div className="flex h-full min-h-screen items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <div className="mb-2 flex justify-center">
            <Logo size="lg" />
          </div>
          <CardTitle className="text-[15px] font-medium">
            {done ? `${name} is connected` : `Connect ${name} to traceroot`}
          </CardTitle>
          <ClientVerifiedBy client={client} />
        </CardHeader>
        <CardContent className="space-y-4">
          {done && selection ? (
            <div role="status" className="py-4 text-center">
              <p className="text-[13px]">
                {name} can now {changing ? "read and make changes in" : "read"}{" "}
                <span className="font-medium">{selection.projectName}</span>.
              </p>
              <p className="mt-1 text-[13px] text-muted-foreground">
                {returnTo?.opensPage
                  ? `Taking you back to ${returnTo.label}...`
                  : "You can close this tab and return to the app."}
              </p>
            </div>
          ) : (
            <>
              <AccountLine
                email={accountEmail}
                pending={pending !== null}
                onSwitchAccount={switchAccount}
              />

              <UnverifiedClientNotice client={client} />

              {selection === null && (
                <p className="py-2 text-center text-[13px] text-muted-foreground">
                  No project is chosen for this connection. Go back to the assistant and connect
                  again.
                </p>
              )}

              {selection && (
                <>
                  <dl className="border text-[12px]">
                    <Row label="Project">
                      <span className="flex items-start justify-between gap-3">
                        <span className="min-w-0 break-words" data-testid="consent-project">
                          <span className="font-medium text-foreground">
                            {selection.projectName}
                          </span>
                          {workspace && (
                            <span className="text-muted-foreground"> · {workspace}</span>
                          )}
                        </span>
                        <a
                          href={restartHref()}
                          className="shrink-0 text-muted-foreground underline hover:text-foreground"
                        >
                          Change
                        </a>
                      </span>
                    </Row>
                    <Row label="Access">
                      {changing ? (
                        <>
                          <span className="font-medium text-foreground">Can make changes.</span>{" "}
                          Can&apos;t delete or edit anything else, or see other projects.
                        </>
                      ) : (
                        <>
                          <span className="font-medium text-foreground">Read-only.</span> Can&apos;t
                          change anything or see other projects.
                        </>
                      )}
                    </Row>
                    <Row label="Can read">{READABLE}</Row>
                    {changing && <Row label="Can change">{CHANGEABLE}</Row>}
                    <Row label="Can also">{FEEDBACK}</Row>
                    {returnTo && (
                      <Row label="Returns to">
                        <span className="break-all font-medium text-foreground">
                          {returnTo.label}
                        </span>
                        {returnTo.opensPage ? "" : " app"}
                      </Row>
                    )}
                  </dl>

                  {changesRequested && (
                    <div className="border px-3 py-2 text-[12px]">
                      <label className="flex items-center gap-2 font-medium text-foreground">
                        <Switch
                          checked={changing}
                          onCheckedChange={setAllowChanges}
                          disabled={!canAllowChanges || pending !== null}
                        />
                        <span className="min-w-0 break-words">
                          Allow changes in {selection.projectName}
                        </span>
                      </label>
                      <p className="mt-1 text-muted-foreground">
                        {canAllowChanges
                          ? `${name} asked to make changes. Leave this off to connect it read-only.`
                          : "Only workspace members and admins can allow changes."}
                      </p>
                    </div>
                  )}

                  {cannotConnect && (
                    <p className="text-[12px] text-muted-foreground">
                      {name} asked only to make changes, so it can&apos;t connect read-only.
                    </p>
                  )}

                  <p className="text-[12px] text-muted-foreground">
                    You can disconnect {name} at any time from{" "}
                    <Link
                      href="/account/settings/connections"
                      className="underline hover:text-foreground"
                    >
                      Connected assistants
                    </Link>{" "}
                    in your account settings.
                  </p>

                  <AuthError message={error} />

                  <div className="flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 text-[13px]"
                      disabled={pending !== null}
                      onClick={() => decide(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      className="h-8 min-w-0 flex-1 text-[13px]"
                      disabled={pending !== null || cannotConnect}
                      onClick={() => decide(true)}
                    >
                      <span className="truncate">
                        {pending === "allow"
                          ? "Connecting..."
                          : `Allow ${name} to ${changing ? "read and change" : "read"} ${selection.projectName}`}
                      </span>
                    </Button>
                  </div>
                </>
              )}

              {!selection && <AuthError message={error} />}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 border-b px-3 py-2 last:border-b-0">
      <dt className="w-20 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1 text-muted-foreground">{children}</dd>
    </div>
  );
}
