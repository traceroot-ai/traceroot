import { generateJWT } from "./jwt";

function normalizeInstallationId(installationId: string): string {
  const normalized = installationId.trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error("Invalid GitHub installation id");
  }
  return normalized;
}

export type InstallationTokenPermissions = Record<string, string>;

export async function getInstallationToken(
  installationId: string,
  appId: string,
  privateKey: string,
  permissions?: InstallationTokenPermissions,
): Promise<{ token: string; expires_at: string }> {
  const safeInstallationId = normalizeInstallationId(installationId);
  const jwtToken = generateJWT(appId, privateKey.replace(/\\n/g, "\n"));

  const headers: Record<string, string> = {
    Authorization: `Bearer ${jwtToken}`,
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "TraceRoot",
  };
  const init: RequestInit = {
    method: "POST",
    headers,
  };
  if (permissions) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify({ permissions });
  }

  const res = await fetch(
    `https://api.github.com/app/installations/${safeInstallationId}/access_tokens`,
    init,
  );

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API error: ${res.status} ${body}`);
  }
  return res.json();
}

export interface GitHubInstallation {
  id: number;
  account: { login: string; id: number; type: string };
  app_id: number;
}

export async function getInstallation(
  installationId: string,
  appId: string,
  privateKey: string,
): Promise<GitHubInstallation> {
  const safeInstallationId = normalizeInstallationId(installationId);
  const jwtToken = generateJWT(appId, privateKey.replace(/\\n/g, "\n"));

  const res = await fetch(`https://api.github.com/app/installations/${safeInstallationId}`, {
    headers: {
      Authorization: `Bearer ${jwtToken}`,
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "TraceRoot",
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API error: ${res.status} ${body}`);
  }
  return res.json();
}
