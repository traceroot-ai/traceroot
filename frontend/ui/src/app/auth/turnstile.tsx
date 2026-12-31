"use client";

import { useEffect, useRef, useState } from "react";
import { TURNSTILE_ACTION, TURNSTILE_ORIGIN } from "@/lib/signup/captcha";

// Minimal Turnstile widget: loads the vendor script once and renders
// explicitly, so no extra dependency. The CSP admits the script through
// 'strict-dynamic' (it is inserted by already-trusted code) and the challenge
// frame through frame-src (see lib/csp.ts).

interface TurnstileApi {
  render: (el: HTMLElement, options: Record<string, unknown>) => string;
  remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_SRC = `${TURNSTILE_ORIGIN}/turnstile/v0/api.js?render=explicit`;
let scriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    // Either failure clears the cache so a later mount can retry the load.
    const fail = (message: string) => {
      window.clearTimeout(timeout);
      script.remove();
      scriptPromise = null;
      reject(new Error(message));
    };
    const timeout = window.setTimeout(() => fail("turnstile timed out"), 15000);
    script.onload = () => {
      window.clearTimeout(timeout);
      if (window.turnstile) resolve(window.turnstile);
      else fail("turnstile missing");
    };
    script.onerror = () => fail("turnstile failed to load");
    document.head.appendChild(script);
  });
  return scriptPromise;
}

function Turnstile({
  siteKey,
  onResult,
}: {
  siteKey: string;
  onResult: (token: string | null) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cancelled = false;
    let widgetId: string | undefined;
    function finish(value: string | null) {
      if (!cancelled) onResult(value);
    }
    loadTurnstile()
      .then((api) => {
        if (cancelled || !container.current) return;
        widgetId = api.render(container.current, {
          sitekey: siteKey,
          action: TURNSTILE_ACTION,
          size: "flexible",
          callback: finish,
          "expired-callback": () => finish(null),
          "error-callback": () => finish(null),
          "timeout-callback": () => finish(null),
        });
      })
      .catch(() => finish(null));
    return () => {
      cancelled = true;
      if (widgetId) window.turnstile?.remove(widgetId);
    };
  }, [siteKey, onResult]);
  return <div className="mt-4" ref={container} />;
}

export function useVerificationChallenge(siteKey?: string) {
  // undefined is loading, null requires an explicit retry. Tokens are single use.
  const [token, setToken] = useState<string | null>();
  const [generation, setGeneration] = useState(0);
  function reset() {
    if (!siteKey) return;
    setToken(undefined);
    setGeneration((n) => n + 1);
  }
  return {
    reset,
    ready: !siteKey || !!token,
    options: siteKey && token ? { fetchOptions: { headers: { "x-captcha-response": token } } } : {},
    widget: !siteKey ? null : token === null ? (
      <p role="status" className="mt-4 text-sm text-muted-foreground">
        Security check didn’t finish.{" "}
        <button type="button" className="font-medium text-brand hover:underline" onClick={reset}>
          Try again
        </button>
      </p>
    ) : (
      <Turnstile key={generation} siteKey={siteKey} onResult={setToken} />
    ),
  };
}
