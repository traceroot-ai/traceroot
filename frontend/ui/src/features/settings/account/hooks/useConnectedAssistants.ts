"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { authClient } from "@/lib/auth-client";
import { disconnectOAuthConnection, listOAuthConnections } from "@/lib/api/oauth";

// Keyed per user, as in useActiveSessions: the rows name the user's projects,
// so an account switch in the same tab must never be served the previous
// account's list.
const connectedAssistantsQueryKey = (userId: string | null) =>
  ["account-settings", "oauth-connections", userId] as const;

/** The assistants this user has connected, and the mutation that disconnects one. */
export function useConnectedAssistants() {
  const queryClient = useQueryClient();
  const { data: session, isPending: sessionPending } = authClient.useSession();
  const userId = session?.session?.userId ?? null;
  const queryKey = connectedAssistantsQueryKey(userId);

  const query = useQuery({
    queryKey,
    queryFn: listOAuthConnections,
    enabled: userId !== null,
    // Drop the rows as soon as the page unmounts.
    gcTime: 0,
  });

  const disconnect = useMutation({
    mutationFn: disconnectOAuthConnection,
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
  });

  return {
    connections: query.data ?? [],
    // The query waits for the session; count that wait as loading so the
    // empty state does not flash first.
    isLoading: query.isLoading || sessionPending,
    isError: query.isError,
    disconnect,
  };
}
