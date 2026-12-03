"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { slackInstallHref } from "@/components/slack/SlackConnectButton";
import { slackSettingsPath } from "@/lib/slack-return";
import { alertChannelsSchema, type AlertChannels } from "../channel-schema";
import type { AlertChannelOptions } from "../hooks/use-alert-channel-options";
import { CONTROL_SIZE } from "./form-controls";
import { SlackIntegrationLink } from "./slack-integration-link";

export function AlertChannelLoadState({ retry }: { retry?: () => void }) {
  return (
    <div className="flex items-center gap-3 p-4 text-[13px] text-muted-foreground">
      <span role="status">
        {retry ? "Notification channels could not be loaded." : "Loading notification channels…"}
      </span>
      {retry && (
        <Button type="button" variant="outline" size="sm" onClick={retry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export function channelProblem(value: AlertChannels, options: AlertChannelOptions): string | null {
  if (value.email === null && !value.slack) return "Select at least one notification channel.";
  if (value.email !== null && !options.emailAvailable)
    return "Email delivery is unavailable. Ask an administrator to configure SMTP.";
  if (!alertChannelsSchema.safeParse(value).success) return "Enter a valid email address.";
  if (value.slack && !options.slack.available) return "Choose an available Slack channel.";
  return null;
}

export function AlertChannelFields({
  value,
  options,
  onChange,
}: {
  value: AlertChannels;
  options: AlertChannelOptions;
  onChange: (value: AlertChannels) => void;
}) {
  const id = useId();
  const emailOn = value.email !== null;
  const [lastEmail, setLastEmail] = useState<string>();
  const suggestedEmail = lastEmail ?? options.defaultEmail ?? "";
  const { slack } = options;
  const settings = slackSettingsPath(options.workspaceId);
  const problem = channelProblem(value, options);
  return (
    <fieldset className="min-w-0 max-w-md space-y-3" aria-describedby={problem ? id : undefined}>
      <legend className="sr-only">Delivery options</legend>
      <div className="space-y-1.5">
        <label className="flex w-fit items-center gap-2 text-[13px] font-medium">
          <Checkbox
            checked={emailOn}
            disabled={!emailOn && !options.emailAvailable}
            onCheckedChange={(checked) => {
              if (value.email !== null) setLastEmail(value.email);
              onChange({ ...value, email: checked ? suggestedEmail : null });
            }}
          />
          Email
        </label>
        <Input
          type="email"
          aria-label="Recipient email"
          className={CONTROL_SIZE}
          placeholder="name@company.com"
          value={value.email ?? suggestedEmail}
          disabled={!emailOn || !options.emailAvailable}
          maxLength={254}
          aria-invalid={
            (emailOn && options.emailAvailable && !alertChannelsSchema.safeParse(value).success) ||
            undefined
          }
          onChange={(e) => onChange({ ...value, email: e.target.value })}
        />
        {!options.emailAvailable && !emailOn && (
          <p className="text-[12px] text-muted-foreground">
            Email requires SMTP on this deployment.
          </p>
        )}
      </div>
      <div className="space-y-1.5">
        <label className="flex w-fit items-center gap-2 text-[13px] font-medium">
          <Checkbox
            checked={value.slack}
            disabled={!value.slack && !slack.available}
            onCheckedChange={(checked) => onChange({ ...value, slack: checked })}
          />
          Slack
        </label>
        {!slack.entitled ? (
          <p className="text-[12px] text-muted-foreground">
            Slack delivery is unavailable on this workspace’s plan.
          </p>
        ) : !slack.connected && !slack.canManage ? (
          <p className="text-[12px] text-muted-foreground">
            Ask a workspace admin to connect Slack.
          </p>
        ) : (
          <SlackIntegrationLink
            href={
              slack.canManage
                ? slack.connected
                  ? settings
                  : slackInstallHref(options.workspaceId, settings)
                : undefined
            }
            isConnected={slack.connected}
            teamName={slack.teamName ?? undefined}
            channelName={slack.channelName ?? undefined}
          />
        )}
        {slack.entitled && slack.connected && !slack.available && (
          <p className="text-[12px] text-muted-foreground">
            {slack.canManage
              ? "Complete Slack setup in workspace settings."
              : "Ask a workspace admin to complete Slack setup."}
          </p>
        )}
      </div>
      {problem && (
        <p id={id} role="status" className="text-[12px] text-destructive">
          {problem}
        </p>
      )}
    </fieldset>
  );
}
