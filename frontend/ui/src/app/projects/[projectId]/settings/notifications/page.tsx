"use client";

import { useParams } from "next/navigation";
import { NotificationsTab } from "@/features/settings/project";
import { ProjectSettingsLayout } from "@/features/settings/scoped-settings-layout";

export default function ProjectSettingsNotificationsPage() {
  const params = useParams();
  const projectId = params.projectId as string;

  return (
    <ProjectSettingsLayout projectId={projectId} tab="notifications">
      <NotificationsTab projectId={projectId} />
    </ProjectSettingsLayout>
  );
}
