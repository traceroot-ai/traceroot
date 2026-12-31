"use client";

import { useEffect, useRef, useState } from "react";
import { useVerificationChallenge } from "./turnstile";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";

export function VerificationResend({
  email,
  callbackURL,
  turnstileSiteKey,
  initialWait = 0,
}: {
  email: string;
  callbackURL: string;
  turnstileSiteKey?: string;
  initialWait?: number;
}) {
  const [wait, setWait] = useState(initialWait);
  const challenge = useVerificationChallenge(wait ? undefined : turnstileSiteKey);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [notice, setNotice] = useState("");
  // Checking an inbox often backgrounds the page and throttles its timers.
  // Measure real time so users do not wait another minute when they come back.
  const [deadline, setDeadline] = useState(() =>
    initialWait ? Date.now() + initialWait * 1000 : 0,
  );
  useEffect(() => {
    if (!deadline) return;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setWait(remaining);
      if (!remaining) setDeadline(0);
    };
    const timer = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [deadline]);
  async function resend() {
    if (wait || busy.current || !challenge.ready) return;
    busy.current = true;
    setPending(true);
    setNotice("");
    try {
      const result = await authClient.sendVerificationEmail({
        email,
        callbackURL,
        ...challenge.options,
      });
      if (result.error) {
        setNotice(result.error.message || "Please try again later.");
        return;
      }
      setDeadline(Date.now() + 60000);
      setWait(60);
      setNotice(
        "If eligible, you’ll receive a link. Sending limits may apply. You can still try an earlier unexpired link.",
      );
    } catch {
      setNotice("Couldn’t request a link. Please try again.");
    } finally {
      challenge.reset();
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <div className="mt-4 space-y-2">
      {challenge.widget}
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={pending || wait > 0 || !challenge.ready}
        onClick={resend}
      >
        {pending
          ? "Requesting…"
          : wait
            ? "Resend button available in " + wait + "s"
            : "Resend verification email"}
      </Button>
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}
    </div>
  );
}
