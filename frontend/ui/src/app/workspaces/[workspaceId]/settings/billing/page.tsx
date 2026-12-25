"use client";

import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { PlanType } from "@traceroot/core";
import { BillingTab } from "@/ee/features/billing/BillingTab";
import { getWorkspace } from "@/lib/api";
import { WorkspaceSettingsLayout } from "@/features/settings/scoped-settings-layout";

export default function WorkspaceSettingsBillingPage() {
  const params = useParams();
  const offer = useSearchParams().get("offer") === "true";
  const workspaceId = params.workspaceId as string;

  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (!offer) return;
    const timer = setTimeout(() => setTimedOut(true), 90000);
    return () => clearTimeout(timer);
  }, [offer, workspaceId]);
  const { data: workspace, isLoading } = useQuery({
    queryKey: ["workspace", workspaceId],
    queryFn: () => getWorkspace(workspaceId),
    refetchInterval: (query) =>
      offer && !query.state.data?.billingSubscriptionId && !timedOut ? 3000 : false,
  });

  return (
    <WorkspaceSettingsLayout workspaceId={workspaceId} tab="billing">
      {offer && !workspace?.billingSubscriptionId && (
        <p role="status">
          {timedOut
            ? "Confirmation is taking longer than expected. Refresh to check again."
            : "Confirming subscription…"}
        </p>
      )}
      {isLoading ? (
        <div className="text-sm text-muted-foreground">Loading...</div>
      ) : (
        <BillingTab
          workspaceId={workspaceId}
          currentPlan={(workspace?.billingPlan as PlanType) || PlanType.FREE}
          hasSubscription={!!workspace?.billingSubscriptionId}
          currentUsage={workspace?.currentUsage}
        />
      )}
    </WorkspaceSettingsLayout>
  );
}
