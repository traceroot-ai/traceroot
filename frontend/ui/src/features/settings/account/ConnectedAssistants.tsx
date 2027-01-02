"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LoadingState } from "@/components/ui/loading-state";
import { Table, TBody, Td, Th, THead, TR, TRHead } from "@/components/ui/table";
import { MCP_DOCS_URL } from "@/features/oauth-connect";
import type { OAuthConnection } from "@/lib/api/oauth";
import { formatRelativeTime } from "@/lib/utils";
import { useConnectedAssistants } from "./hooks";

// The assistants (Claude, ChatGPT and others) this user has connected to a
// project with a sign-in, and whether each can make changes there or only read.
// Disconnecting removes the grant and its tokens; the assistant loses access on
// its next call, so it asks first.
export function ConnectedAssistants() {
  const [confirming, setConfirming] = useState<OAuthConnection | null>(null);
  const { connections, isLoading, isError, disconnect: remove } = useConnectedAssistants();

  return (
    <div className="space-y-6">
      <div className="-mx-4 -mt-4 flex h-11 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-3">
          <h2 className="text-[15px] font-medium">Connected assistants</h2>
          <p className="truncate text-sm text-muted-foreground">
            Assistants with access to one of your projects.
          </p>
        </div>
      </div>

      {remove.error && (
        <p role="alert" className="text-[13px] text-destructive">
          Could not disconnect. Try again.
        </p>
      )}

      <div className="overflow-x-auto border">
        {isLoading ? (
          <div className="px-3 py-4">
            <LoadingState label="Loading connections..." />
          </div>
        ) : isError ? (
          <div className="px-3 py-3 text-[13px] text-muted-foreground">
            Couldn&apos;t load your connections. Try refreshing the page.
          </div>
        ) : connections.length === 0 ? (
          <div className="px-3 py-3 text-[13px] text-muted-foreground">
            <span>No assistants are connected.</span>{" "}
            <a
              href={MCP_DOCS_URL}
              target="_blank"
              rel="noreferrer"
              className="underline hover:text-foreground"
            >
              Set up the MCP server
            </a>{" "}
            in Claude, ChatGPT, Cursor or another assistant to connect it to a project.
          </div>
        ) : (
          <Table>
            <THead>
              <TRHead>
                <Th>Assistant</Th>
                <Th>Project</Th>
                <Th>Access</Th>
                <Th>Published by</Th>
                <Th>Connected</Th>
                <Th className="w-28">
                  <span className="sr-only">Actions</span>
                </Th>
              </TRHead>
            </THead>
            <TBody>
              {connections.map((connection) => (
                <TR key={connection.id} className="last:border-b-0 hover:bg-muted">
                  <Td>{connection.clientName}</Td>
                  <Td>
                    {connection.projectName ?? (
                      <span className="text-muted-foreground">Deleted project</span>
                    )}
                  </Td>
                  <Td className="text-muted-foreground">
                    {connection.canWrite ? "Can make changes" : "Read-only"}
                  </Td>
                  <Td className="text-muted-foreground">
                    {connection.verifiedHost ?? "Self-registered"}
                  </Td>
                  <Td className="text-muted-foreground">
                    {formatRelativeTime(connection.createdAt)}
                  </Td>
                  <Td className="text-right">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 text-[12px]"
                      onClick={() => {
                        remove.reset();
                        setConfirming(connection);
                      }}
                    >
                      Disconnect
                    </Button>
                  </Td>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </div>

      <Dialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setConfirming(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Disconnect {confirming?.clientName}</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            {confirming?.clientName} loses access to{" "}
            <span className="font-medium text-foreground">
              {confirming?.projectName ?? "this project"}
            </span>{" "}
            on its next request, and its tokens are deleted. To use it again, connect it from the
            assistant.
          </DialogDescription>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setConfirming(null)}
              disabled={remove.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() =>
                confirming && remove.mutate(confirming.id, { onSettled: () => setConfirming(null) })
              }
              disabled={remove.isPending}
            >
              {remove.isPending ? "Disconnecting..." : "Disconnect"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
