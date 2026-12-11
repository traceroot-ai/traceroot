/**
 * Signal webhook settings API (ADMIN only on the server).
 */
import { fetchNextApi } from "./client";

export interface SignalWebhookConfig {
  enabled: boolean;
  url: string | null;
  secret_last4: string | null;
}

/** `secret` is present only in the response to the save that created it. */
export type SignalWebhookSaved = SignalWebhookConfig & { secret?: string };

export interface SignalWebhookTestResult {
  ok: boolean;
  status?: number;
  reason?: string;
  duration_ms: number;
}

const base = (workspaceId: string, projectId: string) =>
  `/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/signal-webhook`;

export function getSignalWebhook(workspaceId: string, projectId: string) {
  return fetchNextApi<SignalWebhookConfig>(base(workspaceId, projectId));
}

export function saveSignalWebhook(
  workspaceId: string,
  projectId: string,
  data: { enabled?: boolean; url?: string },
) {
  return fetchNextApi<SignalWebhookSaved>(base(workspaceId, projectId), {
    method: "PUT",
    body: JSON.stringify(data),
  });
}

export function deleteSignalWebhook(workspaceId: string, projectId: string) {
  return fetchNextApi<SignalWebhookConfig>(base(workspaceId, projectId), { method: "DELETE" });
}

export function testSignalWebhook(workspaceId: string, projectId: string) {
  return fetchNextApi<SignalWebhookTestResult>(`${base(workspaceId, projectId)}/test`, {
    method: "POST",
  });
}
