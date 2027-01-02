"use client";

import { useParams } from "next/navigation";
import { ScorerDetailView } from "@/features/scorers/scorer-detail-view";

export default function ScorerPage() {
  const { projectId, source, id } = useParams<{ projectId: string; source: string; id: string }>();
  if (source !== "sdk" && source !== "detector")
    return <p className="p-4">Scorer source not found.</p>;
  return (
    <ScorerDetailView
      key={`${projectId}:${source}:${id}`}
      projectId={projectId}
      source={source}
      id={id}
    />
  );
}
