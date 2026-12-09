import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextResponse } from "next/server";

// GET /api/github/stars: the sidebar's star count, fetched server-side so shared
// IPs don't exhaust GitHub's per-IP limit. Kept in memory, not Next.js's fetch
// cache, so every GitHub call gets the timeout, backoff and validation below.

const REPO_API_URL = "https://api.github.com/repos/traceroot-ai/traceroot";
const FRESH_MS = 60 * 60 * 1000;
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;

let lastGood: { stars: number; fetchedAt: number } | null = null;
let retryAfter = 0;
let inFlight: Promise<void> | null = null;

async function handleGET() {
  return NextResponse.json({ stars: await starCount() });
}

export const GET = withImpersonationPolicy(handleGET);

async function starCount(): Promise<number | null> {
  const now = Date.now();
  const fresh = lastGood !== null && now - lastGood.fetchedAt < FRESH_MS;
  if (!fresh && now >= retryAfter) {
    inFlight ??= fetchStarCount()
      .then((stars) => {
        if (stars === null) retryAfter = Date.now() + FAILURE_BACKOFF_MS;
        else lastGood = { stars, fetchedAt: Date.now() };
      })
      .finally(() => {
        inFlight = null;
      });
    await inFlight;
  }
  return lastGood?.stars ?? null;
}

// null when GitHub fails, times out or returns no valid count.
async function fetchStarCount(): Promise<number | null> {
  try {
    const res = await fetch(REPO_API_URL, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(3000),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { stargazers_count?: unknown };
    const stars = data?.stargazers_count;
    return typeof stars === "number" && Number.isFinite(stars) ? stars : null;
  } catch {
    return null;
  }
}
