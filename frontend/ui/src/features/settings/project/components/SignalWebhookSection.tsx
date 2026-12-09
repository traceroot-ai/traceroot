"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Webhook } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ImpersonationError } from "@/lib/api/errors";
import {
  ApiError,
  deleteSignalWebhook,
  getSignalWebhook,
  saveSignalWebhook,
  testSignalWebhook,
  type SignalWebhookTestResult,
} from "@/lib/api";

const REASON_TEXT: Record<string, string> = {
  "invalid-url": "The URL is not a public https address.",
  "blocked-address": "The URL points to a private, loopback or reserved address.",
  "dns-failure": "The host name could not be resolved.",
  timeout: "The endpoint did not answer within 5 seconds.",
  "connect-failed": "Could not connect to the endpoint.",
  "tls-error": "The endpoint's TLS certificate could not be verified.",
  "redirect-not-followed": "The endpoint answered with a redirect, which is not followed.",
  "http-error": "The endpoint answered with an error status.",
};

export function describeTestResult(r: SignalWebhookTestResult): string {
  if (r.ok) return `Delivered: the endpoint answered HTTP ${r.status} in ${r.duration_ms} ms.`;
  const why = REASON_TEXT[r.reason ?? ""] ?? "The request failed.";
  return r.status ? `Failed (HTTP ${r.status}). ${why}` : `Failed. ${why}`;
}

interface Props {
  workspaceId: string | undefined;
  projectId: string;
}

/** The project's signal webhook: switch, URL, one-time signing secret and a test send. */
export function SignalWebhookSection({ workspaceId, projectId }: Props) {
  const queryClient = useQueryClient();
  const queryKey = ["signal-webhook", projectId];
  const { data, isLoading, error } = useQuery({
    queryKey,
    queryFn: () => getSignalWebhook(workspaceId!, projectId),
    enabled: !!workspaceId,
    retry: false,
    // The saved URL can carry a token: do not keep it in the shared query cache
    // once this block unmounts, so a different account on the same client never sees it.
    gcTime: 0,
  });

  const [enabled, setEnabled] = useState(false);
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<SignalWebhookTestResult | null>(null);

  useEffect(() => {
    if (data) {
      setEnabled(data.enabled);
      setUrl(data.url ?? "");
    }
  }, [data]);

  const save = useMutation({
    mutationFn: () =>
      saveSignalWebhook(workspaceId!, projectId, {
        enabled,
        // Only a changed URL is sent, so switching the webhook off never depends on its host name resolving.
        ...(url.trim() !== (data?.url ?? "") && { url: url.trim() }),
      }),
    // A 409 means the webhook changed under this save (another admin saved or removed it):
    // show what is stored now, next to the message.
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) {
        queryClient.invalidateQueries({ queryKey });
      }
    },
    onSuccess: (saved) => {
      if (saved.secret) setSecret(saved.secret);
      setTestResult(null);
      queryClient.setQueryData(queryKey, {
        enabled: saved.enabled,
        url: saved.url,
        secret_last4: saved.secret_last4,
      });
    },
  });
  const test = useMutation({
    mutationFn: () => testSignalWebhook(workspaceId!, projectId),
    onSuccess: setTestResult,
  });
  const remove = useMutation({
    mutationFn: () => deleteSignalWebhook(workspaceId!, projectId),
    onSuccess: (cleared) => {
      setTestResult(null);
      queryClient.setQueryData(queryKey, cleared);
    },
  });

  const header = (
    <div className="flex items-center gap-1.5">
      <Webhook className="h-3.5 w-3.5 text-muted-foreground" />
      <h4 className="text-[13px] font-medium">Webhook</h4>
    </div>
  );

  if (isLoading) {
    return (
      <div className="border-t border-border px-4 py-3">
        {header}
        <p className="mt-2 text-[12px] text-muted-foreground">Loading...</p>
      </div>
    );
  }
  // A failed background refetch must not hide settings that are already loaded,
  // except a 403: someone who lost admin access must stop seeing the URL.
  const forbidden = error instanceof ApiError && error.status === 403;
  if (error && (!data || forbidden)) {
    return (
      <div className="border-t border-border px-4 py-3">
        {header}
        <p className="mt-2 text-[12px] text-muted-foreground">
          {error instanceof ImpersonationError
            ? error.message
            : forbidden
              ? "Only workspace admins can view or change the webhook."
              : "The webhook settings could not be loaded."}
        </p>
      </div>
    );
  }

  const saved = data ?? { enabled: false, url: null, secret_last4: null };
  const isDirty = enabled !== saved.enabled || url.trim() !== (saved.url ?? "");
  const hasSaved = !!saved.url && !!saved.secret_last4;
  const failure = save.error ?? test.error ?? remove.error;

  return (
    <div className="border-t border-border px-4 py-3">
      {header}
      <label className="mt-2 flex items-center gap-2 text-[13px]">
        <Switch
          id="signal-webhook-enabled"
          checked={enabled}
          onCheckedChange={setEnabled}
          disabled={save.isPending}
        />
        <span>Send new and reopened signals to a webhook</span>
      </label>
      <div className="mt-2 max-w-xl">
        <Input
          aria-label="Webhook URL"
          placeholder="https://example.com/traceroot-webhook"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          disabled={save.isPending}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <p className="mt-2 text-[12px] text-muted-foreground">
        One signed request per alert window, with every signal announced in it. Public https
        endpoints only; redirects are not followed. There are no retries in this version: if the
        endpoint is down, that window is not sent again.
      </p>
      {!url.trim() && saved.url && (
        <p className="mt-1 text-[12px] text-muted-foreground">
          Enter a URL to save, or use Remove to delete the webhook.
        </p>
      )}
      {hasSaved && (
        <p className="mt-1 text-[12px] text-muted-foreground">
          Signing secret: <span className="font-mono">trwhsec_…{saved.secret_last4}</span> (shown
          once, when it was created).
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          size="sm"
          className="min-w-[5.5rem]"
          aria-label="Save webhook"
          onClick={() => save.mutate()}
          disabled={!workspaceId || save.isPending || !isDirty || !url.trim()}
        >
          {save.isPending ? "Saving..." : "Save"}
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-label="Send test"
          onClick={() => test.mutate()}
          disabled={!workspaceId || test.isPending || !hasSaved || isDirty}
        >
          {test.isPending ? "Sending..." : "Send test"}
        </Button>
        {hasSaved && (
          <Button
            size="sm"
            variant="ghost"
            aria-label="Remove webhook"
            onClick={() => remove.mutate()}
            disabled={remove.isPending}
          >
            Remove
          </Button>
        )}
      </div>
      {testResult && (
        <p
          role="status"
          className={`mt-2 text-[12px] ${testResult.ok ? "text-foreground" : "text-destructive"}`}
        >
          {describeTestResult(testResult)}
        </p>
      )}
      {failure && (
        <p role="alert" className="mt-2 text-[12px] text-destructive">
          {failure instanceof Error ? failure.message : "Something went wrong."}
        </p>
      )}

      <Dialog open={secret !== null} onOpenChange={(open) => !open && setSecret(null)}>
        <DialogContent
          // The secret is shown once: only the button closes it, so a stray click does not lose it.
          hideClose
          onInteractOutside={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => e.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>Webhook signing secret</DialogTitle>
            <DialogDescription>
              Copy this secret now. It is shown only once; afterwards only its last four characters
              are visible. Use it to verify the X-TraceRoot-Signature header.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <code className="flex-1 break-all rounded-[2px] bg-muted px-2 py-1.5 text-[12px]">
              {secret}
            </code>
            <CopyButton aria-label="Copy signing secret" value={secret ?? ""} variant="outline" />
          </div>
          <DialogFooter>
            <Button size="sm" onClick={() => setSecret(null)}>
              I&apos;ve copied the secret
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
