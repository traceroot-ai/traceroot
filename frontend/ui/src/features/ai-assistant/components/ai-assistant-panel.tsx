"use client";

import { useState, type ReactNode } from "react";
import { X, Plus, History, Square, AlertTriangle } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { isDecisionAdapter, isDecisionModelId } from "@traceroot/core";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { MessageList } from "./message-list";
import { MessageInput } from "./message-input";
import { PendingDecisionBar } from "./pending-decision-bar";
import { SessionHistory } from "./session-history";
import { AgentTraceSheet } from "./agent-trace-sheet";
import { useAiChatContext } from "./ai-chat-context";
import { getProject, getAvailableLLMModels } from "@/lib/api";
import { useDemoAgentAccess } from "../hooks/use-demo-agent-access";
import { DEMO_AGENT_SEND_DENIED } from "../constants";
import { useRetention } from "@/lib/hooks/use-retention";

interface AiAssistantPanelProps {
  projectId?: string;
  onClose: () => void;
  /**
   * Compact chrome mode (smaller icons) for use inside the trace or session
   * viewer where vertical space is tighter. The header height (h-11) and
   * button size are the same in both modes. Default (false) matches the
   * project-wide right rail used in AppLayout.
   */
  compact?: boolean;
  /**
   * Placement variant. `rail` (default) is the side-panel chrome used by the
   * right rail and the viewer panels: left border, Close button. `page` is the
   * full-page Home placement: full-width header with the content below it
   * centered in a max-width column, and no Close button (the page owns the
   * panel; there is nothing to close). Everything else — header controls,
   * model gate, messages, input — is identical.
   */
  variant?: "rail" | "page";
  /**
   * Optional content rendered vertically centered in the message region while
   * the conversation is empty, models are available, and no send is in flight
   * (once streaming starts the message list takes over so its waiting UI
   * shows). The host page owns the content; the panel owns the placement, so
   * the greeting sits between the header and the input instead of above the
   * whole panel.
   */
  emptyState?: ReactNode;
  /**
   * Page placement only: content at the top of the page column, under the
   * header, shown whatever the conversation and the model list are doing — the
   * project home's next steps.
   */
  pageTop?: ReactNode;
}

/**
 * Pure presentational AI chatbox UI.
 *
 * State lives in {@link AiChatProvider} (at AppLayout root) and is consumed
 * via {@link useAiChatContext}. This component is mounted by whichever host
 * currently owns the AI slot — AppLayout's right rail when there is no
 * trace/session viewer open, otherwise the viewer's own ResizablePanel. The
 * provider above survives all of these mount/unmount cycles, so chat history
 * and stream state persist across host transitions (#784 decoupling).
 */
export function AiAssistantPanel({
  projectId,
  onClose,
  compact = false,
  variant = "rail",
  emptyState,
  pageTop,
}: AiAssistantPanelProps) {
  // In page placement the root spans the full page so the header's bottom
  // border runs edge to edge like every other section header; only the
  // content below it (messages, empty state, input) is centered in the
  // max-width column.
  const { readOnly, loading: accessLoading } = useDemoAgentAccess(projectId);
  const canInteract = !readOnly && !accessLoading;
  const rootCls =
    variant === "page"
      ? "flex h-full w-full flex-col bg-background"
      : "flex h-full flex-col border-l border-border bg-background";
  // Every variant shares the same slim h-11 header, matching the app header height.
  const headerCls = "flex h-11 items-center gap-1 border-b px-4";
  const btnCls = "h-7 w-7 shrink-0 p-0";
  const iconCls = compact ? "h-3.5 w-3.5" : "h-4 w-4";
  const { data: project } = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => getProject(projectId!),
    enabled: !!projectId,
  });

  // workspaceId from project (only available on project pages)
  const workspaceId = project?.workspace_id;

  // The plan's retention window, passed to the transcript so a range left in
  // storage by a workspace that has since downgraded is neither charted nor
  // labeled on a card. (It reuses the project query above; with no project
  // there is no plan to look up, and nothing is clamped.)
  const { retentionDays } = useRetention(projectId ?? "");

  // Check if any models are available (system or BYOK)
  const { data: llmModels } = useQuery({
    queryKey: ["llm-models", workspaceId],
    queryFn: () => getAvailableLLMModels(workspaceId!),
    enabled: !!workspaceId && canInteract,
  });
  // Decision models (a TypeSafe provider, or a detector-only alias on a chat
  // provider such as gpt-6-luna-decisions) cannot run chat.
  const chatProviders =
    llmModels?.byokProviders
      .filter((g) => !isDecisionAdapter(g.adapter))
      .map((g) => ({ ...g, models: g.models.filter((m) => !isDecisionModelId(m.id)) })) ?? [];
  const hasModels =
    !llmModels ||
    llmModels.systemModels.some((g) => g.models.length > 0) ||
    chatProviders.some((g) => g.models.length > 0);

  const unsupportedModels = llmModels
    ? chatProviders.flatMap((g) =>
        g.models.filter((m) => !m.supported).map((m) => ({ id: m.id, provider: g.provider })),
      )
    : [];

  const {
    messages,
    isStreaming,
    sessions,
    historyOpen,
    currentSessionId,
    modelSelection,
    hasPendingDecision,
    pendingDecision,
    known,
    setHistoryOpen,
    setModelSelection,
    handleSend,
    handleDecision,
    handleAbort,
    handleNewSession,
    handleClose,
    handleOpenHistory,
    handleSelectSession,
    handleDeleteSession,
  } = useAiChatContext();

  // Per-step "Open span" into the turn's trace (Task 17). useAiChatContext() doesn't
  // carry projectId — this component already receives it as its own prop, so
  // that's what the sheet is given.
  const [openTrace, setOpenTrace] = useState<{ traceId: string; spanId?: string } | null>(null);

  // Clicking X explicitly ends the conversation: abort any in-flight stream,
  // clear messages, drop the session id. Matches the upstream pre-decoupling
  // behavior (AiChatOverlay's `handleClose`). Trace switching does not go
  // through this path — the panel stays mounted across `↑/↓`, so chat history
  // survives those navigations (#784).
  const handleCloseClick = () => {
    handleClose();
    onClose();
  };

  return (
    <div className={rootCls}>
      {/* Header */}
      <div className={headerCls}>
        {/* On the full page the session controls sit at the right edge. */}
        {variant === "page" && <div className="flex-1" />}
        <TooltipProvider delayDuration={150}>
          {canInteract && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={btnCls}
                  aria-label="New session"
                  onClick={handleNewSession}
                >
                  <Plus className={iconCls} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>New session</TooltipContent>
            </Tooltip>
          )}
        </TooltipProvider>
        <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
          <TooltipProvider delayDuration={150}>
            <Tooltip>
              <TooltipTrigger asChild>
                <PopoverTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className={btnCls}
                    aria-label="History"
                    onClick={handleOpenHistory}
                  >
                    <History className={iconCls} />
                  </Button>
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent>History</TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <PopoverContent
            side="bottom"
            align="start"
            className="z-[70] w-[300px] p-1"
            sideOffset={4}
          >
            <SessionHistory
              sessions={sessions}
              currentSessionId={currentSessionId}
              projectId={projectId ?? ""}
              onSelect={handleSelectSession}
              onDelete={handleDeleteSession}
              readOnly={!canInteract}
            />
          </PopoverContent>
        </Popover>
        {variant !== "page" && <div className="flex-1" />}
        {variant === "rail" && (
          <TooltipProvider delayDuration={150}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={btnCls}
                  aria-label="Close AI Assistant"
                  onClick={handleCloseClick}
                >
                  <X className={iconCls} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Close AI Assistant</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
      </div>

      {/* Everything below the header centers in the page column; in rail
          placement the wrapper spans the panel, so layout is unchanged. */}
      <div
        className={
          variant === "page"
            ? "mx-auto flex min-h-0 w-full max-w-[900px] flex-1 flex-col"
            : "flex min-h-0 flex-1 flex-col"
        }
      >
        {variant === "page" && pageTop && <div className="px-4 pt-4 empty:hidden">{pageTop}</div>}
        {/* Unsupported model warning */}
        {canInteract && unsupportedModels.length > 0 && (
          <div className="mx-3 mt-2 flex items-start gap-2 rounded-md border border-warning-border bg-warning-soft px-3 py-2 text-[12px]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <div>
              <p className="font-medium text-warning">
                Unsupported model{unsupportedModels.length > 1 ? "s" : ""} detected
              </p>
              <p className="mt-0.5 text-warning">
                {unsupportedModels.map((m) => m.id).join(", ")}{" "}
                {unsupportedModels.length > 1 ? "are" : "is"} no longer in the supported model list.
                Update in{" "}
                <a
                  href={`/workspaces/${workspaceId}/settings/model-providers`}
                  className="font-medium underline"
                >
                  Settings &rarr; Model Providers
                </a>
                .
              </p>
            </div>
          </div>
        )}

        {/* Messages */}
        {!readOnly && !hasModels ? (
          <div className="flex flex-1 items-center justify-center px-6">
            <div className="flex max-w-[280px] flex-col items-center gap-3 text-center">
              <AlertTriangle className="h-8 w-8 text-warning" />
              <p className="text-[13px] font-medium">No LLM models available</p>
              <p className="text-[12px] text-muted-foreground">
                To use the AI assistant, configure a system API key (e.g. Anthropic, OpenAI) in your
                environment, or add a BYOK provider in{" "}
                <a
                  href={`/workspaces/${workspaceId}/settings/model-providers`}
                  className="font-medium underline"
                >
                  Workspace Settings &rarr; Model Providers
                </a>
                .
              </p>
            </div>
          </div>
        ) : messages.length === 0 && emptyState && !isStreaming ? (
          // m-auto (not items/justify-center) so that when the region is
          // shorter than the content, the top stays reachable by scrolling
          // instead of clipping outside the scroll container.
          <div className="flex flex-1 overflow-y-auto px-4">
            <div className="m-auto w-full py-6">{emptyState}</div>
          </div>
        ) : (
          <MessageList
            known={known}
            messages={messages}
            sessionStreaming={isStreaming}
            // The sheet below mounts only with a projectId; without one the
            // links would open nothing.
            onOpenTrace={
              projectId ? (traceId, spanId) => setOpenTrace({ traceId, spanId }) : undefined
            }
            projectId={projectId}
            retentionDays={projectId ? retentionDays : undefined}
          />
        )}

        {/* A parked proposal is decided here, at the composer, not on its
            card: create/skip are the reply. Keyed by the decision so a
            superseding proposal re-arms the buttons in place. */}
        {canInteract && pendingDecision !== null && (
          <PendingDecisionBar
            key={pendingDecision.decisionId}
            decision={pendingDecision}
            onDecide={handleDecision}
          />
        )}

        {/* Input. It stays mounted while the demo access check runs, so the
            layout does not jump, but it is disabled until we know whether
            the visitor is read-only. */}
        <MessageInput
          onSend={handleSend}
          modelSelection={modelSelection}
          onModelChange={setModelSelection}
          disabled={accessLoading || !projectId || (!readOnly && !hasModels)}
          blockedReason={readOnly ? DEMO_AGENT_SEND_DENIED : undefined}
          workspaceId={workspaceId}
          // While a proposal awaits a decision, a typed reply revises it —
          // except a delete, which a reply skips; the bar says so instead.
          placeholder={
            hasPendingDecision && pendingDecision?.approvalClass !== "approval"
              ? "Reply to revise"
              : undefined
          }
          actions={
            canInteract &&
            isStreaming && (
              <button
                onClick={handleAbort}
                className="flex items-center gap-1 rounded px-2 py-1 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground"
                title="Stop generation"
              >
                <Square className="h-3 w-3 fill-current" />
                Stop
              </button>
            )
          }
        />
      </div>
      {projectId && (
        <AgentTraceSheet
          projectId={projectId}
          traceId={openTrace?.traceId ?? null}
          spanId={openTrace?.spanId}
          onClose={() => setOpenTrace(null)}
        />
      )}
    </div>
  );
}
