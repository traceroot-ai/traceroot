"use client";

import { useState, useEffect } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { Mail } from "lucide-react";
import { FaSlack } from "react-icons/fa";
import { Button, buttonVariants } from "@/components/ui/button";
import { LoadingState } from "@/components/ui/loading-state";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ALERT_WINDOWS, DEFAULT_ALERT_WINDOW, type AlertWindow } from "@traceroot/core";
import { cn } from "@/lib/utils";
import { updateProject } from "@/lib/api";
import { ApiError } from "@/lib/api/errors";
import { useProject } from "@/features/projects/hooks";
import { useSlackStatus } from "@/features/integrations/hooks/useSlackIntegration";
import { AlertChannelsEditor } from "@/features/detectors/components/alert-channels-editor";
import { isRoleDenied } from "./DetectorsTab";
import { SignalWebhookSection } from "./SignalWebhookSection";

interface NotificationsTabProps {
  projectId: string;
}

/** Recipients as they are saved: trimmed, with blank rows dropped. */
function normalizeRecipients(emails: string[]): string[] {
  return emails.map((e) => e.trim()).filter((e) => e.length > 0);
}

export function NotificationsTab({ projectId }: NotificationsTabProps) {
  const queryClient = useQueryClient();
  const { data: project, isLoading } = useProject(projectId);
  const {
    data: slack,
    isLoading: slackLoading,
    isError: slackError,
  } = useSlackStatus(project?.workspace_id);

  const [emailAddresses, setEmailAddresses] = useState<string[]>([]);
  const [alertWindow, setAlertWindow] = useState<AlertWindow>(DEFAULT_ALERT_WINDOW);

  // Each draft follows only its own saved value, so the refetch after one save
  // keeps an unsaved edit to the other setting.
  const savedEmailsKey = project ? JSON.stringify(project.alert_emails ?? []) : null;
  const savedWindow = project
    ? ((project.alert_window as AlertWindow) ?? DEFAULT_ALERT_WINDOW)
    : null;

  useEffect(() => {
    if (savedEmailsKey !== null) {
      setEmailAddresses(JSON.parse(savedEmailsKey) as string[]);
    }
  }, [savedEmailsKey]);

  useEffect(() => {
    if (savedWindow !== null) {
      setAlertWindow(savedWindow);
    }
  }, [savedWindow]);

  const emailsMutation = useMutation({
    mutationFn: (emails: string[]) => {
      if (!project) throw new Error("Project not found");
      return updateProject(project.workspace_id!, projectId, {
        alert_emails: normalizeRecipients(emails),
        expected_alert_emails: project.alert_emails ?? [],
      });
    },
    onError: (error) => {
      if (isRoleDenied(error)) {
        setEmailAddresses(project?.alert_emails ?? []);
        queryClient.invalidateQueries({ queryKey: ["workspace", project?.workspace_id] });
      } else if (error instanceof ApiError && error.status === 409) {
        queryClient.invalidateQueries({ queryKey: ["project", projectId] });
      }
    },
    onSuccess: (saved, emails) => {
      // Show the list as the server saved it (blank rows dropped, the creator's
      // automatic copy first), unless the user kept editing while the save ran.
      setEmailAddresses((current) =>
        current === emails ? (saved.alert_emails ?? normalizeRecipients(emails)) : current,
      );
      queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
  });

  const windowMutation = useMutation({
    mutationFn: (w: AlertWindow) => {
      if (!project) throw new Error("Project not found");
      return updateProject(project.workspace_id!, projectId, { alert_window: w });
    },
    onError: (error) => {
      if (isRoleDenied(error)) {
        setAlertWindow((project?.alert_window as AlertWindow) ?? DEFAULT_ALERT_WINDOW);
        queryClient.invalidateQueries({ queryKey: ["workspace", project?.workspace_id] });
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
  });

  const savedEmails = project?.alert_emails ?? [];
  const isEmailsDirty =
    emailAddresses.length !== savedEmails.length ||
    emailAddresses.some((e, i) => e !== savedEmails[i]);
  const isWindowDirty =
    alertWindow !== ((project?.alert_window as AlertWindow) ?? DEFAULT_ALERT_WINDOW);
  // Save is only meaningful once the project query has resolved.
  const canSave = !!project;

  if (isLoading) {
    return <div className="text-[13px] text-muted-foreground">Loading...</div>;
  }

  return (
    <div className="space-y-4">
      <div className="-mx-4 -mt-4 flex min-h-11 flex-col justify-center gap-0.5 border-b border-border px-4 py-2 sm:flex-row sm:items-center sm:justify-start sm:gap-3">
        <h2 className="text-[15px] font-medium">Notifications</h2>
        <p className="text-[13px] text-muted-foreground">
          Where signals from detectors and loops are sent.
        </p>
      </div>

      <div className="border">
        <div className="flex h-9 items-center border-b border-border px-4">
          <h3 className="text-[13px] font-medium">Channels</h3>
        </div>

        {/* Email subsection */}
        <div className="px-4 py-3">
          <div className="flex items-center gap-1.5">
            <Mail className="h-3.5 w-3.5 text-muted-foreground" />
            <h4 className="text-[13px] font-medium">Email</h4>
          </div>
          <div className="mt-2">
            <AlertChannelsEditor emailAddresses={emailAddresses} onChange={setEmailAddresses} />
          </div>
          <p className="mt-2 text-[12px] text-muted-foreground">
            New and reopened signals from detectors and loops are batched into one email per alert
            window.
          </p>
          {emailsMutation.isError && (
            <p role="alert" className="mt-2 text-[12px] text-destructive">
              Failed to save email recipients: {emailsMutation.error.message}
            </p>
          )}
          <Button
            size="sm"
            className="mt-3 min-w-[5.5rem]"
            onClick={() => emailsMutation.mutate(emailAddresses)}
            disabled={!canSave || emailsMutation.isPending || !isEmailsDirty}
          >
            {emailsMutation.isPending ? "Saving..." : "Save"}
          </Button>
        </div>

        {/* Slack subsection — read-only mirror, configured at workspace settings */}
        <div className="border-t border-border px-4 py-3">
          <div className="flex items-center gap-1.5">
            <FaSlack className="h-3.5 w-3.5 text-muted-foreground" />
            <h4 className="text-[13px] font-medium">Slack</h4>
          </div>
          {slackLoading ? (
            <LoadingState label="Loading Slack status..." className="mt-2" />
          ) : slackError ? (
            <p className="mt-2 text-[12px] text-muted-foreground">
              Couldn&apos;t load Slack status. Try refreshing the page.
            </p>
          ) : (
            <>
              <p className="mt-2 text-[12px] text-muted-foreground">
                {slack?.connected ? (
                  <>
                    Connected to{" "}
                    <span className="font-medium text-foreground">{slack.teamName}</span>
                    {slack.channel ? <> · #{slack.channel.name}</> : <> · No channel selected</>}
                  </>
                ) : (
                  <>Not connected.</>
                )}
              </p>
              {project?.workspace_id && (
                <Link
                  href={`/workspaces/${project.workspace_id}/settings/integrations`}
                  className={cn(buttonVariants({ size: "sm" }), "mt-3 min-w-[5.5rem]")}
                >
                  {slack?.connected ? "Manage" : "Connect"}
                </Link>
              )}
            </>
          )}
        </div>

        {/* Webhook subsection */}
        <SignalWebhookSection workspaceId={project?.workspace_id} projectId={projectId} />
      </div>

      <div className="border">
        <div className="flex h-9 items-center border-b border-border px-4">
          <h3 className="text-[13px] font-medium">Alert window</h3>
        </div>
        <div className="px-4 py-3">
          <div className="max-w-xs">
            <Select value={alertWindow} onValueChange={(v) => setAlertWindow(v as AlertWindow)}>
              <SelectTrigger aria-label="window">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(ALERT_WINDOWS) as AlertWindow[]).map((w) => (
                  <SelectItem key={w} value={w}>
                    {`Every ${w}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <p className="mt-2 text-[12px] text-muted-foreground">
            New and reopened signals in each window are sent as one notification.
          </p>
          {windowMutation.isError && (
            <p role="alert" className="mt-2 text-[12px] text-destructive">
              Failed to save alert window: {windowMutation.error.message}
            </p>
          )}
          <Button
            size="sm"
            className="mt-3 min-w-[5.5rem]"
            aria-label="Save alert window"
            onClick={() => windowMutation.mutate(alertWindow)}
            disabled={!canSave || windowMutation.isPending || !isWindowDirty}
          >
            {windowMutation.isPending ? "Saving..." : "Save"}
          </Button>
        </div>
      </div>
    </div>
  );
}
