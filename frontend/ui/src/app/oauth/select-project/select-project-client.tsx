"use client";

import { useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { Check, Loader2, Search } from "lucide-react";
import { hasMinRole, Role } from "@traceroot/core";
import { authClient } from "@/lib/auth-client";
import { createProject } from "@/lib/api/projects";
import { setProjectSelection } from "@/lib/api/oauth";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Logo } from "@/components/Logo";
import { cn } from "@/lib/utils";
import { ClientVerifiedBy, UnverifiedClientNotice } from "@/features/oauth-connect";
import { useWorkspaces } from "@/features/workspaces/hooks";
import { CONTINUE_PATH, type OAuthClientDisplay } from "@/lib/oauth/client-display";
import type { Project, Workspace } from "@/types/api";

// GET /api/workspaces also lists each workspace's project names.
type WorkspaceWithProjectNames = Workspace & { projects?: Pick<Project, "id" | "name">[] };

type WorkspaceGroup = {
  id: string;
  name: string;
  canCreate: boolean;
  projects: Pick<Project, "id" | "name">[];
};

// Past this many projects the list gets a search box.
export const SEARCH_THRESHOLD = 6;

function toGroups(workspaces: WorkspaceWithProjectNames[]): WorkspaceGroup[] {
  return workspaces
    .filter((w) => !w.is_demo)
    .map((w) => ({
      id: w.id,
      name: w.name,
      canCreate: hasMinRole(w.role, Role.MEMBER),
      projects: [...(w.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

// Step one of connecting an assistant: which project may it read? The choice is
// recorded for this sign-in, then the authorization carries on to the consent
// page. It is asked every time, so a user never grants a project they did not just
// pick.
export function SelectProjectClient({ client = null }: { client?: OAuthClientDisplay | null }) {
  const { data: workspaces, isError: loadFailed, refetch } = useWorkspaces();
  const groups = useMemo(() => (workspaces ? toGroups(workspaces) : null), [workspaces]);
  const [picked, setPicked] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [pending, setPending] = useState(false);
  const [continueError, setContinueError] = useState<string | null>(null);
  const error = continueError ?? (loadFailed ? "Could not load your projects." : null);
  const assistant = client?.name ?? "The assistant";

  const all = groups?.flatMap((g) => g.projects) ?? [];
  const total = all.length;
  // A lone project is picked for the user.
  const selected = picked ?? (total === 1 ? all[0].id : null);
  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!groups || !needle) return groups;
    return groups
      .map((g) => ({
        ...g,
        projects: g.projects.filter(
          (p) => p.name.toLowerCase().includes(needle) || g.name.toLowerCase().includes(needle),
        ),
      }))
      .filter((g) => g.projects.length > 0);
  }, [groups, filter]);

  async function handleContinue() {
    if (!selected) return;
    setPending(true);
    setContinueError(null);
    try {
      await setProjectSelection(selected);
      const { data, error: continueError } = await authClient.oauth2.continue({
        postLogin: true,
      });
      if (continueError || !data?.url) throw new Error("continue failed");
      window.location.href = data.url;
    } catch {
      setContinueError("Something went wrong. Go back to the assistant and try connecting again.");
      setPending(false);
    }
  }

  return (
    <div className="flex h-full min-h-screen items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <div className="mb-2 flex justify-center">
            <Logo size="lg" />
          </div>
          <CardTitle className="text-[15px] font-medium">
            Choose a project for {assistant}
          </CardTitle>
          <ClientVerifiedBy client={client} />
        </CardHeader>
        <CardContent className="space-y-4">
          <UnverifiedClientNotice client={client} />

          <p className="text-center text-[13px] text-muted-foreground">
            {assistant} will be able to read this project&apos;s data, and no other project.
            You&apos;ll review what it can see next.
          </p>

          {groups === null && !loadFailed && (
            <div className="flex flex-col items-center gap-2 py-6 text-[13px] text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin" />
              <p>Loading projects...</p>
            </div>
          )}

          {groups !== null && total === 0 && (
            <EmptyState
              groups={groups}
              onCreated={(id) => {
                setPicked(id);
                void refetch();
              }}
            />
          )}

          {groups !== null && total > SEARCH_THRESHOLD && (
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Search projects"
                aria-label="Search projects"
                className="h-8 pl-8 text-[13px]"
              />
            </div>
          )}

          {visible && total > 0 && (
            <div
              role="radiogroup"
              aria-label="Project"
              className="max-h-[320px] overflow-y-auto border"
            >
              {visible.length === 0 && (
                <p className="px-3 py-3 text-[13px] text-muted-foreground">
                  No project matches &ldquo;{filter}&rdquo;.
                </p>
              )}
              {visible.map((group) => (
                <section
                  key={group.id}
                  aria-label={group.name}
                  className="border-b last:border-b-0"
                >
                  <h2 className="flex h-8 items-center border-b bg-muted px-3 text-[12px] font-medium text-muted-foreground">
                    {group.name}
                  </h2>
                  <ul>
                    {group.projects.map((p) => {
                      const checked = selected === p.id;
                      return (
                        <li key={p.id} className="border-b last:border-b-0">
                          <button
                            type="button"
                            role="radio"
                            aria-checked={checked}
                            onClick={() => setPicked(p.id)}
                            className={cn(
                              "flex h-8 w-full items-center gap-2 px-3 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                              checked ? "bg-accent" : "hover:bg-muted",
                            )}
                          >
                            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                              {checked && <Check aria-hidden className="h-3.5 w-3.5" />}
                            </span>
                            <span className="truncate">{p.name}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {error && (
            <div className="border border-danger-border bg-danger-soft p-3 text-[12px] text-danger">
              {error}
            </div>
          )}

          {total > 0 && (
            <Button
              size="sm"
              className="h-8 w-full text-[13px]"
              disabled={!selected || pending}
              onClick={handleContinue}
            >
              {pending ? "Continuing..." : "Continue"}
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// No project yet. With a workspace to put one in, create it here and pick it;
// with none, set one up through onboarding, which returns to this authorization.
function EmptyState({
  groups,
  onCreated,
}: {
  groups: WorkspaceGroup[];
  onCreated: (projectId: string) => void;
}) {
  const workspace = groups.find((g) => g.canCreate) ?? null;
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!workspace) {
    const restart = `${CONTINUE_PATH}${typeof window === "undefined" ? "" : window.location.search}`;
    return (
      <div className="border px-3 py-3 text-[13px] text-muted-foreground">
        <p>
          You don&apos;t have a project yet. Set one up and you&apos;ll come straight back here to
          finish connecting.
        </p>
        <Link
          href={`/onboarding?callbackUrl=${encodeURIComponent(restart)}`}
          className={cn(buttonVariants({ size: "sm" }), "mt-3 h-8 w-full text-[13px]")}
        >
          Set up a project
        </Link>
      </div>
    );
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!workspace || !name.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const project = await createProject(workspace.id, name.trim());
      onCreated(project.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the project.");
      setCreating(false);
    }
  }

  return (
    <form onSubmit={create} className="space-y-3">
      <p className="text-[13px] text-muted-foreground">
        You don&apos;t have a project yet. Create one in{" "}
        <span className="font-medium text-foreground">{workspace.name}</span> to connect. It starts
        empty; send traces to it any time.
      </p>
      <div>
        <label htmlFor="oauth-new-project" className="mb-1 block text-[13px] font-medium">
          Project name
        </label>
        <Input
          id="oauth-new-project"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. checkout-agent"
          className="h-8 text-[13px]"
          maxLength={100}
        />
        {error && <p className="mt-1 text-[12px] text-danger">{error}</p>}
      </div>
      <Button
        type="submit"
        size="sm"
        className="h-8 w-full text-[13px]"
        disabled={!name.trim() || creating}
      >
        {creating ? "Creating..." : "Create"}
      </Button>
    </form>
  );
}
