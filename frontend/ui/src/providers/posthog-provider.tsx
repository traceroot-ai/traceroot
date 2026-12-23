"use client";

import posthog from "posthog-js";
import { PostHogProvider } from "posthog-js/react";
import { useState } from "react";
import { scrubCaptureResult } from "@/lib/analytics-scrub";
import { runtimeConfig } from "@/lib/runtime-config";

let initialized = false;

function initAnalytics() {
  if (initialized) return;
  const { posthogKey, posthogHost } = runtimeConfig();
  if (typeof window === "undefined" || !posthogKey || !posthogHost) return;
  initialized = true;

  posthog.init(posthogKey, {
    api_host: posthogHost,
    ui_host: "https://us.posthog.com",
    person_profiles: "identified_only",
    capture_pageview: false,
    capture_pageleave: true,
    // Secret query parameters (a password reset link's token) never leave the browser.
    before_send: (result) => scrubCaptureResult(result),
    loaded: (ph) => {
      if (process.env.NODE_ENV === "development") ph.debug();
    },
  });
}

export function PHProvider({ children }: { children: React.ReactNode }) {
  // Runs once, during the first render, before the page-view effect below can
  // ask the client to capture anything.
  useState(() => initAnalytics());
  return <PostHogProvider client={posthog}>{children}</PostHogProvider>;
}
