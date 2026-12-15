"use client";

import { useId, useState } from "react";
import { ImpersonationError } from "@/lib/api/errors";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AddButton } from "@/components/ui/add-button";
import { DeleteIconButton } from "@/components/ui/delete-button";
import { CopyButton } from "@/components/ui/copy-button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatRelativeTime } from "@/lib/utils";
import {
  getAccessKeys,
  createAccessKey,
  updateAccessKey,
  deleteAccessKey,
  type AccessKey,
} from "@/lib/api";
import type { AccessKeyScope, MintableAccessKeyScope } from "@/types/api";

interface AccessKeysTabProps {
  projectId: string;
}

/** The access levels the create dialog offers, default first. */
const ACCESS_LEVEL_OPTIONS: {
  value: MintableAccessKeyScope;
  label: string;
  description: string;
}[] = [
  {
    value: "ingest",
    label: "Ingest",
    description: "Send telemetry, write labels, datasets and evaluation runs, and read",
  },
  {
    value: "read",
    label: "Read only",
    description: "Can read project data but not send telemetry or change anything",
  },
];

const SCOPE_BADGE_LABEL: Record<AccessKeyScope, string> = {
  read: "Read only",
  ingest: "Ingest",
  admin: "Admin",
};

/**
 * A read-only key was asked for but the server minted something wider. An older
 * dashboard route drops the `scope` field it does not know and mints its
 * default, `ingest`, so the client checks what it got rather than trusting the
 * request. The key is revoked and never shown.
 */
class ReadOnlyKeyNotCreatedError extends Error {}

const READ_ONLY_NOT_CREATED_MESSAGE =
  "The server could not create a read-only key; nothing was created. Try again after the update finishes.";
const READ_ONLY_NOT_REVOKED_MESSAGE =
  "The server created a key that is not read-only and it could not be removed. Delete it from the list below, then try again after the update finishes.";

/** Whether a key can send telemetry, i.e. belongs in the SDK's `.env`. */
function canIngest(scope: AccessKeyScope | undefined): boolean {
  return scope !== "read";
}

function formatKeyHint(keyHint: string): string {
  if (keyHint.startsWith("tr-")) {
    const rest = keyHint.slice(3);
    if (rest.length > 8) {
      return `tr-${rest.slice(0, 4)}...${rest.slice(-4)}`;
    }
    return keyHint;
  }
  return keyHint;
}

export function AccessKeysTab({ projectId }: AccessKeysTabProps) {
  const queryClient = useQueryClient();
  const formId = useId();

  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyScope, setNewKeyScope] = useState<MintableAccessKeyScope>("ingest");
  const [newKeyData, setNewKeyData] = useState<{
    key: string;
    keyHint: string;
    scope: AccessKeyScope;
  } | null>(null);
  const [editingKey, setEditingKey] = useState<{ id: string; name: string } | null>(null);
  const [keyToDelete, setKeyToDelete] = useState<AccessKey | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");

  const { data, isLoading, error } = useQuery({
    queryKey: ["access-keys", projectId],
    queryFn: () => getAccessKeys(projectId),
  });

  const createMutation = useMutation({
    mutationFn: async ({ name, scope }: { name: string; scope: MintableAccessKeyScope }) => {
      const response = await createAccessKey(projectId, name || undefined, scope);
      // Only a read request needs checking: an older server that ignores
      // `scope` mints `ingest`, which is what an ingest request asked for.
      if (scope === "read" && response.data.scope !== "read") {
        try {
          await deleteAccessKey(projectId, response.data.id);
        } catch {
          throw new ReadOnlyKeyNotCreatedError(READ_ONLY_NOT_REVOKED_MESSAGE);
        } finally {
          queryClient.invalidateQueries({ queryKey: ["access-keys", projectId] });
        }
        throw new ReadOnlyKeyNotCreatedError(READ_ONLY_NOT_CREATED_MESSAGE);
      }
      return response;
    },
    onSuccess: (response, { scope }) => {
      queryClient.invalidateQueries({ queryKey: ["access-keys", projectId] });
      setNewKeyData({
        key: response.data.key,
        keyHint: response.data.key_hint,
        scope: response.data.scope ?? scope,
      });
      setNewKeyName("");
      setNewKeyScope("ingest");
      setShowCreateDialog(false);
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ keyId, name }: { keyId: string; name: string | null }) =>
      updateAccessKey(projectId, keyId, name),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["access-keys", projectId] });
      setEditingKey(null);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (keyId: string) => deleteAccessKey(projectId, keyId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["access-keys", projectId] });
      setKeyToDelete(null);
      setDeleteConfirmText("");
    },
  });

  const handleCreate = () => {
    createMutation.mutate({ name: newKeyName, scope: newKeyScope });
  };

  const handleCloseNewKey = () => {
    setNewKeyData(null);
  };

  const handleSaveNote = () => {
    if (editingKey) {
      updateMutation.mutate({ keyId: editingKey.id, name: editingKey.name || null });
    }
  };

  const accessKeys = data?.access_keys || [];

  // The `.env` block configures the SDK, which sends telemetry, so it only ever
  // shows a key that can: a fresh ingest key, else the newest one in the list.
  // The list is newest first. A read-only key is never offered here.
  const newestIngestKey = accessKeys.find((k) => canIngest(k.scope));
  const envBlockContent =
    newKeyData && canIngest(newKeyData.scope)
      ? `TRACEROOT_API_KEY="${newKeyData.key}"`
      : newestIngestKey
        ? `TRACEROOT_API_KEY="${formatKeyHint(newestIngestKey.key_hint)}"`
        : `TRACEROOT_API_KEY="tr-..."`;

  if (error instanceof ImpersonationError) {
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        {error.message}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="-mx-4 -mt-4 flex h-11 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex items-center gap-1.5">
          <h2 className="text-[15px] font-medium">Project API Keys</h2>
          <Info className="h-3.5 w-3.5 text-muted-foreground" />
        </div>
        <AddButton
          onClick={() => {
            createMutation.reset();
            setNewKeyScope("ingest");
            setShowCreateDialog(true);
          }}
        >
          Create new API key
        </AddButton>
      </div>

      <div className="border">
        <div className="flex h-9 items-center justify-between border-b px-4">
          <span className="text-[13px] font-medium">.env</span>
          <CopyButton
            aria-label="Copy environment configuration"
            value={envBlockContent}
            className="h-7 w-7"
          />
        </div>
        <div className="bg-muted px-4 py-2.5 font-mono text-[12px]">
          <pre className="whitespace-pre-wrap">{envBlockContent}</pre>
        </div>
      </div>

      {newKeyData && (
        <div className="border border-success-border bg-success-soft">
          <div className="px-4 py-3">
            <p className="mb-2 text-xs font-medium text-success">
              New API key created! Copy it now - you won&apos;t see it again.
            </p>
            {!canIngest(newKeyData.scope) && (
              <p className="mb-2 text-xs text-muted-foreground">
                Read-only key: use it for reading project data; it can&apos;t send telemetry.
              </p>
            )}
            <div className="mb-2 flex items-center gap-2">
              <code className="flex-1 border bg-white px-2 py-1.5 font-mono text-xs dark:bg-black">
                {newKeyData.key}
              </code>
              <CopyButton aria-label="Copy API key" value={newKeyData.key} variant="outline" />
            </div>
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={handleCloseNewKey}>
              I&apos;ve copied the key
            </Button>
          </div>
        </div>
      )}

      <Dialog open={showCreateDialog} onOpenChange={setShowCreateDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create API Key</DialogTitle>
            <DialogDescription>
              Create a new API key to authenticate with the traceroot SDK.
            </DialogDescription>
          </DialogHeader>
          <div>
            <label htmlFor={`${formId}-key-name`} className="mb-2 block text-sm font-medium">
              Name (optional)
            </label>
            <Input
              placeholder="e.g., Production, Development"
              id={`${formId}-key-name`}
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleCreate()}
            />
          </div>
          <fieldset className="min-w-0">
            <legend className="mb-2 block text-sm font-medium">Access</legend>
            <div className="space-y-2">
              {ACCESS_LEVEL_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className="flex cursor-pointer items-start gap-2 border px-3 py-2 has-[:checked]:border-foreground"
                >
                  <input
                    type="radio"
                    name={`${formId}-key-scope`}
                    value={option.value}
                    checked={newKeyScope === option.value}
                    onChange={() => setNewKeyScope(option.value)}
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-foreground"
                  />
                  <span>
                    <span className="block text-[13px] font-medium">{option.label}</span>
                    <span className="block text-[12px] text-muted-foreground">
                      {option.description}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          {(createMutation.error instanceof ImpersonationError ||
            createMutation.error instanceof ReadOnlyKeyNotCreatedError) && (
            <p role="alert" className="text-sm text-destructive">
              {createMutation.error.message}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCreateDialog(false)}>
              Cancel
            </Button>
            <Button onClick={handleCreate} disabled={createMutation.isPending}>
              {createMutation.isPending ? "Creating..." : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!editingKey} onOpenChange={(open) => !open && setEditingKey(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit Note</DialogTitle>
            <DialogDescription>Update the note for this API key.</DialogDescription>
          </DialogHeader>
          <div>
            <Input
              placeholder="e.g., Production, Development"
              aria-label="Note"
              value={editingKey?.name || ""}
              onChange={(e) =>
                setEditingKey(editingKey ? { ...editingKey, name: e.target.value } : null)
              }
              onKeyDown={(e) => e.key === "Enter" && handleSaveNote()}
            />
          </div>
          {updateMutation.error instanceof ImpersonationError && (
            <p role="alert" className="text-sm text-destructive">
              {updateMutation.error.message}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditingKey(null)}>
              Cancel
            </Button>
            <Button onClick={handleSaveNote} disabled={updateMutation.isPending}>
              {updateMutation.isPending ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!keyToDelete}
        onOpenChange={(open) => {
          if (!open) {
            setKeyToDelete(null);
            setDeleteConfirmText("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete API Key</DialogTitle>
            <DialogDescription>
              This action cannot be undone. This will permanently delete the API key &quot;
              <span className="font-semibold">
                {keyToDelete?.name || formatKeyHint(keyToDelete?.key_hint || "")}
              </span>
              &quot;.
            </DialogDescription>
          </DialogHeader>
          <div>
            <p className="mb-2 text-sm text-muted-foreground">
              Type{" "}
              <span className="font-mono font-semibold text-foreground">
                {keyToDelete?.name || "delete"}
              </span>{" "}
              to confirm:
            </p>
            <Input
              value={deleteConfirmText}
              onChange={(e) => setDeleteConfirmText(e.target.value)}
              placeholder={keyToDelete?.name ? "API key name" : "Type 'delete'"}
              className="h-8 text-[13px]"
            />
          </div>
          {deleteMutation.error instanceof ImpersonationError && (
            <p role="alert" className="text-sm text-destructive">
              {deleteMutation.error.message}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setKeyToDelete(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (keyToDelete) {
                  deleteMutation.mutate(keyToDelete.id);
                }
              }}
              disabled={
                deleteConfirmText !== (keyToDelete?.name || "delete") || deleteMutation.isPending
              }
            >
              {deleteMutation.isPending ? "Deleting..." : "Delete API Key"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <div className="border">
        {isLoading ? (
          <div className="px-3 py-3 text-[13px] text-muted-foreground">Loading API keys...</div>
        ) : accessKeys.length === 0 ? (
          <div className="px-3 py-3 text-[13px] text-muted-foreground">
            No API keys yet. Create one to start using the SDK.
          </div>
        ) : (
          <table className="data-table w-full">
            <thead>
              <tr className="border-b text-left">
                <th className="px-3 py-2 text-[12px] font-medium text-muted-foreground">Name</th>
                <th className="px-3 py-2 text-[12px] font-medium text-muted-foreground">Key</th>
                <th className="px-3 py-2 text-[12px] font-medium text-muted-foreground">Access</th>
                <th className="px-3 py-2 text-[12px] font-medium text-muted-foreground">Created</th>
                <th className="px-3 py-2 text-[12px] font-medium text-muted-foreground">
                  Last Used
                </th>
                <th className="w-10 px-3 py-2 text-[12px] font-medium text-muted-foreground"></th>
              </tr>
            </thead>
            <tbody>
              {accessKeys.map((key: AccessKey) => (
                <tr key={key.id} className="border-b last:border-b-0 hover:bg-muted">
                  <td className="px-3 py-2">
                    <button
                      onClick={() => {
                        updateMutation.reset();
                        setEditingKey({ id: key.id, name: key.name || "" });
                      }}
                      className="cursor-pointer text-left hover:underline"
                    >
                      {key.name || <span className="text-muted-foreground">-</span>}
                    </button>
                  </td>
                  <td className="px-3 py-2">
                    <code className="bg-muted px-1.5 py-0.5 font-mono text-[12px]">
                      {formatKeyHint(key.key_hint)}
                    </code>
                  </td>
                  <td className="px-3 py-2">
                    {key.scope && <Badge>{SCOPE_BADGE_LABEL[key.scope]}</Badge>}
                  </td>
                  <td className="px-3 py-2 text-muted-foreground">
                    {formatRelativeTime(key.create_time)}
                  </td>
                  <td className="px-3 py-2 text-muted-foreground">
                    {key.last_use_time ? formatRelativeTime(key.last_use_time) : "Never"}
                  </td>
                  <td className="px-3 py-2">
                    <DeleteIconButton
                      aria-label={`Delete API key ${key.name || formatKeyHint(key.key_hint)}`}
                      className="h-6 w-6"
                      onClick={() => {
                        deleteMutation.reset();
                        setKeyToDelete(key);
                        setDeleteConfirmText("");
                      }}
                      disabled={deleteMutation.isPending}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
