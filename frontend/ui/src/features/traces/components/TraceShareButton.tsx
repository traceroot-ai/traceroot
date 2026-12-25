"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

export function TraceShareButton({ projectId, traceId }: { projectId: string; traceId: string }) {
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState("");
  const [message, setMessage] = useState("");
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}/share`;

  async function request(method: string) {
    setBusy(true);
    setMessage("");
    try {
      const res = await fetch(
        endpoint,
        method === "GET" ? { method, cache: "no-store" } : { method },
      );
      if (!res.ok)
        throw new Error("Could not update sharing. Check your project access and retry.");
      const data = await res.json();
      if (method === "POST") {
        setLink(new URL(data.path, window.location.origin).href);
        setActive(true);
      } else if (method === "DELETE") {
        setLink("");
        setActive(false);
        setMessage("All links for this trace were revoked.");
      } else {
        setActive(data.links.length > 0);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (value) {
          setLink("");
          setMessage("");
          void request("GET");
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          Share
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share trace snapshot</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          Anyone with the link can view span timing, types and error status for up to seven days,
          subject to trace retention. Names, input, output and metadata are excluded.
        </DialogDescription>
        <Button disabled={busy} onClick={() => void request("POST")}>
          Create read-only link
        </Button>
        {link && (
          <div className="flex gap-2">
            <input
              aria-label="Share link"
              readOnly
              value={link}
              className="min-w-0 flex-1 rounded border p-2"
            />
            <Button
              onClick={async () => {
                try {
                  if (!navigator.clipboard) throw new Error("Clipboard unavailable");
                  await navigator.clipboard.writeText(link);
                  setMessage("Link copied.");
                } catch {
                  setMessage("Select the link to copy it.");
                }
              }}
            >
              Copy
            </Button>
          </div>
        )}
        {active && (
          <Button variant="destructive" disabled={busy} onClick={() => void request("DELETE")}>
            Revoke all links
          </Button>
        )}
        {message && (
          <p role="status" className="text-sm">
            {message}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
