"use client";

import { useParams } from "next/navigation";
import { PageBackHeader } from "@/features/dashboards/components/PageBackHeader";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { RepairAttemptView } from "@/features/repairs/components/RepairAttemptView";

/** One repair attempt, read from the API on every load. */
export default function RepairAttemptPage() {
  const params = useParams();
  const projectId = params.projectId as string;
  const attemptId = params.attemptId as string;

  return (
    <div className="relative flex h-full text-[13px]">
      <ProjectBreadcrumb projectId={projectId} />
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <PageBackHeader
          backHref={`/projects/${projectId}/traces`}
          backLabel="Traces"
          title="Repair attempt"
        />
        <div className="min-h-0 flex-1 overflow-auto">
          <RepairAttemptView projectId={projectId} attemptId={attemptId} />
        </div>
      </div>
    </div>
  );
}
