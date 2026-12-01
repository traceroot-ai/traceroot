"use client";

import Link from "next/link";
import { Plus } from "lucide-react";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertChannelFields } from "./alert-channels";
import {
  defaultAlertChannels,
  firstAlertChannelsKey,
  useAlertChannelOptions,
  type AlertChannelOptions,
} from "../hooks/use-alert-channel-options";
import type { AlertChannels } from "../channel-schema";
import { Step } from "./step";

interface AlertsOnboardingProps {
  projectId: string;
}

export function AlertsOnboarding({ projectId }: AlertsOnboardingProps) {
  const { data: options, isError } = useAlertChannelOptions(projectId);
  if (!options) {
    return (
      <p className="p-4 text-[13px] text-muted-foreground">
        {isError ? "Notification channels could not be loaded." : "Loading notification channels…"}
      </p>
    );
  }
  if ("readOnly" in options)
    return <p className="p-12 text-center text-[13px] text-muted-foreground">No alerts yet.</p>;
  return (
    <FirstAlertSteps
      key={`${projectId}:${options.userId}`}
      projectId={projectId}
      options={options}
    />
  );
}

function FirstAlertSteps({
  projectId,
  options,
}: AlertsOnboardingProps & { options: AlertChannelOptions }) {
  const client = useQueryClient();
  const [channels, setChannels] = useState<AlertChannels>(() => defaultAlertChannels(options));
  return (
    <div className="mx-auto w-full max-w-lg px-4 pt-12">
      <div className="text-center">
        <h1 className="text-[15px] font-medium">Get started with Alerts</h1>
        <p className="mx-auto mt-2 max-w-md text-[13px] text-muted-foreground">
          Choose where your first alert goes, then set its condition.
        </p>
      </div>

      <div className="mt-8">
        <Step
          index={1}
          title="Choose notification channels"
          description="Select one or both for your first alert."
        >
          <AlertChannelFields value={channels} options={options} onChange={setChannels} />
        </Step>

        <Step
          index={2}
          isLast
          title="Create an alert"
          description="Choose a metric — latency, cost, or token usage — and the threshold that triggers the alert."
        >
          <Link
            onClick={() => {
              client.setQueryData(firstAlertChannelsKey(projectId, options.userId), channels);
            }}
            href={`/projects/${projectId}/alerts/new`}
            className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-3 text-[12px] font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New alert
          </Link>
        </Step>
      </div>
    </div>
  );
}
