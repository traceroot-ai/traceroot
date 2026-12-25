"use client";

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

  const { data: workspace, isLoading } = useQuery({
    queryKey: ["workspace", workspaceId],
    queryFn: () => getWorkspace(workspaceId),
    refetchInterval: (query) =>
      offer && !query.state.data?.billingSubscriptionId && query.state.dataUpdateCount < 30
        ? 3000
        : false,
  });

  return (
    <WorkspaceSettingsLayout workspaceId={workspaceId} tab="billing">
      {offer && !workspace?.billingSubscriptionId && (
        <p role="status">Confirming subscription… Refresh if this takes more than a minute.</p>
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
