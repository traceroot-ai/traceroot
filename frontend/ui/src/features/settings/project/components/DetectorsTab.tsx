"use client";

import { useState, useEffect } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { requiresExplicitHostedSource } from "@traceroot/core";
import { updateProject } from "@/lib/api";
import { ApiError, ImpersonationError } from "@/lib/api/errors";
import { useProject } from "@/features/projects/hooks";
import {
  ModelSelector,
  type ModelSelection,
} from "@/features/ai-assistant/components/model-selector";

interface DetectorsTabProps {
  projectId: string;
}

export function isRoleDenied(error: unknown): boolean {
  return (
    error instanceof ApiError && !(error instanceof ImpersonationError) && error.status === 403
  );
}

export function DetectorsTab({ projectId }: DetectorsTabProps) {
  const queryClient = useQueryClient();
  const { data: project, isLoading } = useProject(projectId);

  const [agentModelSelection, setAgentModelSelection] = useState<ModelSelection>({
    model: "",
    provider: "",
    source: "system",
    adapter: "",
  });

  useEffect(() => {
    if (project) {
      setAgentModelSelection((prev) => ({
        ...prev,
        model: project.rca_model ?? "",
        provider: project.rca_provider ?? "",
        source: (project.rca_source as "system" | "byok") ?? "system",
      }));
    }
  }, [project]);

  const modelMutation = useMutation({
    mutationFn: (selection: ModelSelection) => {
      if (!project) throw new Error("Project not found");
      return updateProject(project.workspace_id!, projectId, {
        rca_model: selection.model || null,
        rca_provider: selection.provider || null,
        rca_source: selection.source === "byok" ? "byok" : "system",
      });
    },
    onError: (error) => {
      if (isRoleDenied(error)) {
        setAgentModelSelection({
          model: project?.rca_model ?? "",
          provider: project?.rca_provider ?? "",
          source: (project?.rca_source as "system" | "byok") ?? "system",
          adapter: "",
        });
        queryClient.invalidateQueries({ queryKey: ["workspace", project?.workspace_id] });
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
  });

  const isModelDirty =
    agentModelSelection.model !== (project?.rca_model ?? "") ||
    agentModelSelection.provider !== (project?.rca_provider ?? "") ||
    agentModelSelection.source !== (project?.rca_source ?? "system");
  // Save is only meaningful once the project query has resolved.
  const canSave = !!project;

  if (isLoading) {
    return <div className="text-[13px] text-muted-foreground">Loading...</div>;
  }

  return (
    <div className="space-y-4">
      <div className="-mx-4 -mt-4 flex h-11 items-center gap-3 border-b border-border px-4">
        <h2 className="text-[15px] font-medium">Detectors</h2>
        <p className="text-[13px] text-muted-foreground">Settings shared across all detectors.</p>
      </div>

      <div className="border">
        <div className="flex h-9 items-center border-b border-border px-4">
          <h3 className="text-[13px] font-medium">Agent model</h3>
        </div>
        <div className="px-4 py-3">
          <div className="max-w-xs">
            <ModelSelector
              value={agentModelSelection}
              onChange={setAgentModelSelection}
              workspaceId={project?.workspace_id}
              allowModelOnlyMatch={
                project?.rca_source === "system" ||
                !requiresExplicitHostedSource(project?.rca_model)
              }
              field
            />
          </div>
          <p className="mt-2 text-[12px] text-muted-foreground">
            Used for deep analysis when a finding is triggered. Shared across all detectors.
          </p>
          {modelMutation.isError && (
            <p role="alert" className="mt-2 text-[12px] text-destructive">
              Failed to save agent model: {modelMutation.error.message}
            </p>
          )}
          <Button
            size="sm"
            className="mt-3 min-w-[5.5rem]"
            onClick={() => modelMutation.mutate(agentModelSelection)}
            disabled={!canSave || modelMutation.isPending || !isModelDirty}
          >
            {modelMutation.isPending ? "Saving..." : "Save"}
          </Button>
        </div>
      </div>
    </div>
  );
}
