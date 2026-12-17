import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextResponse } from "next/server";

// GET /api/github/stars
//
// The repo's star count for the sidebar widget (components/layout/GitHubStarWidget.tsx).
// Browsers used to ask GitHub directly, which allows 60 unauthenticated calls an
// hour per IP, so everyone behind a shared office or VPN address lost the count
// once that ran out. Fetching it here lets Next.js cache the answer for an hour
// per server instance, whoever asks. Next.js stores only 200 responses, so a
// rate-limited or failed call is never cached; after the hour it keeps serving
// the last good count while it refreshes in the background.
//
// The count is public, so the route does no auth check of its own beyond the
// session cookie proxy.ts already requires for /api/github/*.

const REPO_API_URL = "https://api.github.com/repos/traceroot-ai/traceroot";

async function handleGET() {
  return NextResponse.json({ stars: await fetchStarCount() });
}

export const GET = withImpersonationPolicy(handleGET);

// The star count, or null when GitHub is unreachable, slow or rate-limited.
// A self-hosted server without outbound internet ends up here every time.
async function fetchStarCount(): Promise<number | null> {
  try {
    const res = await fetch(REPO_API_URL, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(3000),
      next: { revalidate: 3600 },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { stargazers_count?: unknown };
    const stars = data?.stargazers_count;
    return typeof stars === "number" && Number.isFinite(stars) ? stars : null;
  } catch {
    return null;
  }
}
