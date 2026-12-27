"use client";

import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@/lib/api/errors";
import type { ScorerCatalogDetailResponse, ScorerCatalogResponse, ScorerSource } from "./types";

async function read<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok)
    throw new ApiError(response.status, `Could not load scorers (${response.status})`);
  return response.json() as Promise<T>;
}

export interface ScorerFilters {
  source: string;
  method: string;
  search: string;
  cursor: string | null;
}

export function useScorerCatalog(projectId: string, filters: ScorerFilters) {
  const params = new URLSearchParams({ limit: "50" });
  for (const name of ["source", "method", "search", "cursor"] as const) {
    if (filters[name]) params.set(name, filters[name]!);
  }
  return useQuery({
    queryKey: ["scorer-catalog", projectId, filters],
    queryFn: ({ signal }) =>
      read<ScorerCatalogResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/scorers?${params}`,
        signal,
      ),
    enabled: !!projectId,
    retry: false,
  });
}

export function useScorerCatalogDetail(projectId: string, source: ScorerSource, id: string) {
  return useQuery({
    queryKey: ["scorer-catalog-detail", projectId, source, id],
    queryFn: ({ signal }) =>
      read<ScorerCatalogDetailResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/scorers/${source}/${encodeURIComponent(id)}`,
        signal,
      ),
    enabled: !!projectId && !!id,
    retry: false,
  });
}
