"use client";

/**
 * The repair page's reads and writes. The attempt is always read from the API (on
 * load, on focus, on reconnect and on a timer while it can still change), never
 * from a stream, so a reload at any stage shows the stored state.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { StartRepairAttemptRequest } from "@traceroot/core/repair-attempts";
import { repairApi, RepairRequestError } from "./api";
import { attemptRefetchInterval } from "./wording";

export const repairKeys = {
  availability: (projectId: string) => ["repairs", projectId, "availability"] as const,
  attempt: (projectId: string, attemptId: string) =>
    ["repairs", projectId, "attempt", attemptId] as const,
  candidate: (projectId: string, attemptId: string) =>
    ["repairs", projectId, "attempt", attemptId, "candidate"] as const,
  ci: (projectId: string, attemptId: string) =>
    ["repairs", projectId, "attempt", attemptId, "ci"] as const,
};

/** A refusal (4xx) will not change on a retry; anything else gets two more tries. */
const retryUnlessRefused = (count: number, error: unknown) =>
  !(error instanceof RepairRequestError && error.status < 500) && count < 2;

export function useRepairAvailability(projectId: string, enabled = true) {
  return useQuery({
    queryKey: repairKeys.availability(projectId),
    queryFn: () => repairApi.availability(projectId),
    enabled,
    staleTime: 60_000,
    retry: retryUnlessRefused,
  });
}

export function useRepairAttempt(projectId: string, attemptId: string) {
  return useQuery({
    queryKey: repairKeys.attempt(projectId, attemptId),
    queryFn: () => repairApi.attempt(projectId, attemptId),
    refetchInterval: (query) => attemptRefetchInterval(query.state.data?.state),
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: retryUnlessRefused,
  });
}

/** The checked diff, read once per verified candidate (the seal names it). */
export function useRepairCandidate(projectId: string, attemptId: string, seal: string | null) {
  return useQuery({
    queryKey: [...repairKeys.candidate(projectId, attemptId), seal],
    queryFn: () => repairApi.candidate(projectId, attemptId),
    enabled: seal !== null,
    staleTime: Infinity,
    retry: retryUnlessRefused,
  });
}

export function useRepairCiStatus(projectId: string, attemptId: string, published: boolean) {
  return useQuery({
    queryKey: repairKeys.ci(projectId, attemptId),
    queryFn: () => repairApi.ciStatus(projectId, attemptId),
    enabled: published,
    refetchInterval: (query) => (query.state.data?.state === "pending" ? 30_000 : false),
    refetchOnWindowFocus: true,
    retry: retryUnlessRefused,
  });
}

export function useApproveRepair(projectId: string, attemptId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { rowVersion: number; seal: string }) =>
      repairApi.approve(projectId, attemptId, body),
    // Success or refusal, the stored attempt is what the page shows next.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: repairKeys.attempt(projectId, attemptId) }),
  });
}

export function useCancelRepair(projectId: string, attemptId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => repairApi.cancel(projectId, attemptId),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: repairKeys.attempt(projectId, attemptId) }),
  });
}

export function useStartRepair(projectId: string) {
  return useMutation({
    mutationFn: (body: StartRepairAttemptRequest) => repairApi.start(projectId, body),
  });
}
