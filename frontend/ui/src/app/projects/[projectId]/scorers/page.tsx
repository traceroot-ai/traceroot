"use client";

import { useParams } from "next/navigation";
import { ScorersView } from "@/features/scorers/scorers-view";

export default function ScorersPage() {
  const { projectId } = useParams<{ projectId: string }>();
  return <ScorersView projectId={projectId} />;
}
