import { NextRequest, NextResponse } from "next/server";
import {
  ATTRIBUTION_COOKIE,
  ATTRIBUTION_MAX_AGE_SECONDS,
  encodeAttributionCookie,
  getUtmParams,
} from "@/lib/marketing-attribution";
import { turnstileKeys } from "@/lib/signup/captcha";
import { buildContentSecurityPolicy, cspHeaderName, REPORTING_ENDPOINTS } from "@/lib/csp";
import { safeCallbackUrl } from "@/lib/safe-callback-url";

// Every page carries a Content-Security-Policy with a fresh nonce (lib/csp.ts).
// Next.js reads the nonce from the policy on the request and adds it to its own
// scripts; the root layout reads x-nonce for the theme script.
function nextWithCsp(req: NextRequest): NextResponse {
  // API routes answer with JSON rather than a page, so a policy would do nothing.
  if (req.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.next();
  }
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  // Next.js takes the scheme from the TLS connection, or from X-Forwarded-Proto
  // behind a proxy that terminates TLS.
  const https = req.nextUrl.protocol === "https:";
  const policy = buildContentSecurityPolicy({
    nonce,
    isDev: process.env.NODE_ENV === "development",
    posthogKey: process.env.NEXT_PUBLIC_POSTHOG_KEY,
    posthogHost: process.env.NEXT_PUBLIC_POSTHOG_HOST,
    apiUrl: process.env.NEXT_PUBLIC_API_URL,
    appUrl: process.env.NEXT_PUBLIC_APP_URL,
    turnstile: !!turnstileKeys({
      TRACEROOT_CLOUD_ENV: process.env.TRACEROOT_CLOUD_ENV,
      SIGNUP_GUARD_REDIS_URL: process.env.SIGNUP_GUARD_REDIS_URL,
      TURNSTILE_SITE_KEY: process.env.TURNSTILE_SITE_KEY,
      TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY,
    }),
    mediaOrigins: process.env.CSP_MEDIA_ORIGINS,
    https,
  });
  const header = cspHeaderName(process.env.CSP_MODE);

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set(header, policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set(header, policy);
  if (https) {
    response.headers.set("Reporting-Endpoints", REPORTING_ENDPOINTS);
  }
  return response;
}

export function proxy(req: NextRequest) {
  // better-auth prefixes cookies with __Secure- in HTTPS environments
  const token =
    req.cookies.get("better-auth.session_token") ??
    req.cookies.get("__Secure-better-auth.session_token");

  if (!token && req.nextUrl.pathname === "/api/billing/redeem") {
    return NextResponse.json(
      { error: "Sign in again." },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }
  const isRedeem = req.nextUrl.pathname === "/redeem";
  const utm = getUtmParams(req.nextUrl.searchParams);
  let response: NextResponse;
  // Auth pages remain public. /device owns its sign-in round-trip, preserving
  // the user_code; approval still requires a session in its server handler.
  if (!token && !req.nextUrl.pathname.startsWith("/auth/") && req.nextUrl.pathname !== "/device") {
    const authUrl = new URL(isRedeem ? "/auth/sign-up" : "/auth/sign-in", req.url);
    // The query is part of the destination, not decoration: /onboarding keeps
    // its pointer back to a waiting `traceroot setup` run in ?callbackUrl, so a
    // pathname-only value returns the visitor to a bare page with nothing left
    // to hand the terminal back to. /redeem is the exception: promo codes never
    // travel in URLs, so only campaign attribution fields are forwarded.
    authUrl.searchParams.set(
      "callbackUrl",
      isRedeem ? "/redeem" : safeCallbackUrl(`${req.nextUrl.pathname}${req.nextUrl.search}`),
    );
    for (const [key, value] of Object.entries(utm)) authUrl.searchParams.set(key, value);
    response = NextResponse.redirect(authUrl);
  } else if (token && isRedeem && req.nextUrl.search) {
    response = NextResponse.redirect(new URL("/redeem", req.url));
  } else {
    response = nextWithCsp(req);
  }

  if (
    !token &&
    req.method === "GET" &&
    process.env.NEXT_PUBLIC_POSTHOG_KEY &&
    process.env.NEXT_PUBLIC_POSTHOG_HOST &&
    Object.keys(utm).length
  ) {
    // The same campaign can bring a visitor back later. Refresh every tagged
    // visit, accepting the small timestamp shift on the forwarded sign-in hop.
    const value = encodeAttributionCookie({ capturedAt: Date.now(), utm });
    if (value)
      response.cookies.set(ATTRIBUTION_COOKIE, value, {
        path: "/",
        maxAge: ATTRIBUTION_MAX_AGE_SECONDS,
        sameSite: "lax",
        secure: req.nextUrl.protocol === "https:",
      });
  }
  return response;
}

export const config = {
  matcher: [
    // Protect all routes except:
    // - api/auth (auth routes)
    // - api/public (API-key-authed, not a cookie; each route calls its own
    //   Bearer helper from lib/public-auth.ts or lib/eval/auth.ts, some of
    //   which also check the key's scope)
    // - api/internal (internal API for Python backend, uses X-Internal-Secret)
    // - api/cli (CLI token exchange, authenticates by bearer session token, no cookie)
    // - api/billing/webhook (Stripe webhook, uses signature verification)
    // - api/email/unsubscribe (signed-token authed; reached from email links and one-click POSTs, no cookie)
    // - api/email/resend (verified against the raw body and Svix headers)
    // - api/health, exact (load balancer / kubelet liveness probe; a 307 here reads as unhealthy)
    // - api/csp-report (browsers post policy violation reports without the session)
    // - .well-known (OAuth discovery metadata, fetched by assistants with no session)
    // - _next (Next.js internals)
    // - static files, app/icon.png, app/apple-icon.png
    // auth/* pages (sign-in, sign-up) are matched so they get the policy;
    // proxy() lets them through without a session.
    "/((?!api/auth|api/public|api/internal|api/cli|api/billing/webhook|api/email/unsubscribe|api/email/resend$|api/health$|api/csp-report|\\.well-known|api/github/token|api/github/callback|api/github/install-callback|_next/static|_next/image|images/|favicon.ico|icon.png$|apple-icon.png$).*)",
  ],
};
