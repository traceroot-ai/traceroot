/**
 * Access Key API functions
 */
import { fetchNextApi } from "./client";
import { ApiError } from "./errors";
import type { AccessKey, AccessKeyCreatedResponse, MintableAccessKeyScope } from "@/types/api";

export async function getAccessKeys(projectId: string): Promise<{ access_keys: AccessKey[] }> {
  return fetchNextApi<{ access_keys: AccessKey[] }>(`/projects/${projectId}/api-keys`);
}

export async function createAccessKey(
  projectId: string,
  name?: string,
  scope: MintableAccessKeyScope = "ingest",
): Promise<{ data: AccessKeyCreatedResponse }> {
  // Older dashboard handlers ignore an unfamiliar scope on the collection route.
  const path = `/projects/${projectId}/api-keys${scope === "read" ? "/read-only" : ""}`;
  const response = await fetchNextApi<AccessKeyCreatedResponse>(path, {
    method: "POST",
    body: JSON.stringify({ name: name || null, scope }),
  }).catch((error: unknown) => {
    if (scope === "read" && error instanceof ApiError && error.status === 405) {
      throw new ApiError(
        405,
        "Read-only keys aren't available on this server yet. Reload the page and try again.",
      );
    }
    throw error;
  });
  if (scope === "read" && response.scope !== "read") {
    throw new Error("The server did not confirm read-only access for this key.");
  }
  return { data: response };
}

export async function updateAccessKey(
  projectId: string,
  keyId: string,
  name: string | null,
): Promise<AccessKey> {
  return fetchNextApi<AccessKey>(`/projects/${projectId}/api-keys/${keyId}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export async function deleteAccessKey(projectId: string, keyId: string): Promise<void> {
  return fetchNextApi<void>(`/projects/${projectId}/api-keys/${keyId}`, {
    method: "DELETE",
  });
}

// Legacy aliases
export const getApiKeys = getAccessKeys;
export const createApiKey = createAccessKey;
export const updateApiKey = updateAccessKey;
export const deleteApiKey = deleteAccessKey;
