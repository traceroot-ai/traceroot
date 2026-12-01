/**
 * Base API client utilities for TraceRoot
 */
import { authClient } from "@/lib/auth-client";
import { clientEnv } from "@/env.client";

import { ApiError, throwIfImpersonationDenied } from "./errors";

// Re-export: the class lives in the dependency-free errors module, but most
// callers already import it from the client — keep both paths working.
export { ApiError };

// Python backend URL for trace APIs only
const TRACE_API_BASE = clientEnv.NEXT_PUBLIC_API_URL;

/**
 * Fetch from Next.js API routes (no auth headers needed, uses cookies)
 */
export async function fetchNextApi<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${endpoint}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  if (!response.ok) {
    await throwIfImpersonationDenied(response);
    const error = await response.json().catch(() => ({ error: "Unknown error" }));
    throw new ApiError(response.status, error.error || `API error: ${response.status}`);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return response.json();
}

/** Settles with `work`, or rejects with the signal's reason as soon as it aborts. */
function rejectOnAbort<T>(work: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export type TraceApiUser = { id: string; email?: string | null };

/**
 * Fetch from Python backend (for traces - needs user headers).
 * Pass `user` from a React hook's session to avoid a redundant getSession() call.
 */
export async function fetchTraceApi<T>(
  endpoint: string,
  options: RequestInit = {},
  user?: TraceApiUser,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (user?.id) {
    headers["x-user-id"] = user.id;
    if (user.email) headers["x-user-email"] = user.email;
    // x-user-name intentionally omitted: HTTP headers must be ASCII and the
    // backend does not use it. Non-ASCII names (e.g. Chinese characters) would
    // cause a TypeError in the browser's fetch API.
  } else {
    // Fallback: fetch session imperatively (for non-hook callers)
    // A caller's signal bounds the lookup too, so a hung session read cannot outlive it.
    const { data: session } = await rejectOnAbort(authClient.getSession(), options.signal);
    if (session?.user) {
      headers["x-user-id"] = session.user.id;
      if (session.user.email) headers["x-user-email"] = session.user.email;
    }
  }

  const response = await fetch(`${TRACE_API_BASE}${endpoint}`, {
    ...options,
    credentials: "include",
    headers: {
      ...headers,
      ...options.headers,
    },
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: "Unknown error" }));
    throw new ApiError(response.status, error.detail ?? `API error: ${response.status}`);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return response.json();
}
