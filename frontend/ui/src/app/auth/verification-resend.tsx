"use client";

import { useEffect, useRef, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";

export function VerificationResend({
  email,
  callbackURL,
  initialWait = 0,
}: {
  email: string;
  callbackURL: string;
  initialWait?: number;
}) {
  const [wait, setWait] = useState(initialWait);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!wait) return;
    const timer = window.setTimeout(() => setWait(wait - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [wait]);
  async function resend() {
    if (wait || busy.current) return;
    busy.current = true;
    setPending(true);
    setNotice("");
    try {
      const result = await authClient.sendVerificationEmail({ email, callbackURL });
      if (result.error) {
        setNotice(result.error.message || "Please try again later.");
        return;
      }
      setWait(60);
      setNotice(
        "If eligible, you’ll receive a link. Sending limits may apply. You can still try an earlier unexpired link.",
      );
    } catch {
      setNotice("Couldn’t request a link. Please try again.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <div className="mt-4 space-y-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={pending || wait > 0}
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
