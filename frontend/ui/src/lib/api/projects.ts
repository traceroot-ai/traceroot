/**
 * Project API functions
 */
import { fetchNextApi } from "./client";
import type { Project } from "@/types/api";

export async function getProjects(workspaceId: string): Promise<Project[]> {
  const response = await fetchNextApi<{ projects: Project[] }>(
    `/workspaces/${workspaceId}/projects`,
  );
  return response.projects;
}

export function getProject(projectId: string) {
  return fetchNextApi<Project & { workspace_id: string; read_at?: string }>(
    `/projects/${projectId}`,
  );
}

export async function getProjectFirstTraceTime(projectId: string) {
  const result = await fetchNextApi<{ first_trace_receive_time: string | null }>(
    `/projects/${encodeURIComponent(projectId)}/first-trace`,
  );
  return result.first_trace_receive_time;
}

export async function createProject(
  workspaceId: string,
  name: string,
  trace_ttl_days?: number,
): Promise<Project> {
  return fetchNextApi<Project>(`/workspaces/${workspaceId}/projects`, {
    method: "POST",
    body: JSON.stringify({ name, trace_ttl_days }),
  });
}

export async function updateProject(
  workspaceId: string,
  projectId: string,
  data: {
    name?: string;
    trace_ttl_days?: number | null;
    rca_model?: string | null;
    rca_provider?: string | null;
    rca_source?: string | null;
    alert_emails?: string[];
    expected_alert_emails?: string[];
    alert_window?: string;
  },
): Promise<Project> {
  return fetchNextApi<Project>(`/workspaces/${workspaceId}/projects/${projectId}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function deleteProject(workspaceId: string, projectId: string): Promise<void> {
  return fetchNextApi<void>(`/workspaces/${workspaceId}/projects/${projectId}`, {
    method: "DELETE",
  });
}

/** Which of the project home's next steps the project has done. */
export interface ProjectNextSteps {
  first_trace: boolean;
  detector: boolean;
  signal: boolean;
  eval_run: boolean;
  /** Omitted when ineligible. A temporary read failure returns null so Home can retry. */
  loop?: {
    done: boolean;
    active: boolean;
    target: "new" | "list" | { id: string } | null;
  } | null;
}

export async function getProjectNextSteps(projectId: string): Promise<ProjectNextSteps> {
  return fetchNextApi<ProjectNextSteps>(`/projects/${projectId}/next-steps`);
}
