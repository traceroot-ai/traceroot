import { useQuery } from "@tanstack/react-query";
import { useSession } from "@/lib/auth-client";
import type { AlertChannels } from "../channel-schema";

export interface AlertChannelOptions {
  userId: string;
  workspaceId: string;
  defaultEmail: string | null;
  emailAvailable: boolean;
  slack: {
    available: boolean;
    entitled: boolean;
    connected: boolean;
    teamName: string | null;
    channelName: string | null;
    canManage: boolean;
  };
}

export function useAlertChannelOptions(projectId: string) {
  const { data: session } = useSession();
  return useQuery({
    queryKey: ["alert-channel-options", projectId, session?.user.id],
    enabled: Boolean(session?.user.id),
    queryFn: async (): Promise<AlertChannelOptions | { readOnly: true }> => {
      const res = await fetch(`/api/projects/${projectId}/alerts/notification-options`);
      if (!res.ok) throw new Error("Notification channels could not be loaded.");
      return res.json();
    },
    refetchOnWindowFocus: "always",
  });
}

export function defaultAlertChannels(options: AlertChannelOptions): AlertChannels {
  return { slack: false, email: options.emailAvailable ? options.defaultEmail : null };
}

// The first-use page hands its selection to one new rule in this tab.
export const firstAlertChannelsKey = (projectId: string, userId: string) =>
  ["first-alert-channels", projectId, userId] as const;
