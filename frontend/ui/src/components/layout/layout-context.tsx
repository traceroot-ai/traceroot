"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { AiTraceContext } from "@/features/ai-assistant/types";

// Kept apart from app-layout so components AppLayout renders can read it
// without importing AppLayout back.
interface LayoutContextType {
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  headerContent: ReactNode;
  setHeaderContent: (content: ReactNode) => void;
  aiPanelOpen: boolean;
  setAiPanelOpen: (open: boolean) => void;
  aiContext: AiTraceContext | null;
  setAiContext: (context: AiTraceContext | null) => void;
  // Pre-load an existing chat session (e.g. RCA from the detector findings
  // flow). Set alongside aiContext + aiPanelOpen when opening the panel into
  // an existing session; clear when opening a fresh chat.
  aiInitialSessionId: string | undefined;
  setAiInitialSessionId: (sessionId: string | undefined) => void;
  // Open the rail on an existing chat session, with no trace context. Unlike
  // setting the three fields above, it survives the reset that closes the rail
  // on navigation, so a page can open a session from its first effects.
  openAiSession: (sessionId: string) => void;
  hideAiButton: boolean;
  setHideAiButton: (hide: boolean) => void;
  // Hosts (TraceViewerPanel / SessionDetailPanel) claim ownership of the AI
  // visual slot on mount so AppLayout's project-wide rail steps aside and the
  // host's own ResizablePanel renders the assistant instead. Returns an
  // unregister callback for the host's effect cleanup.
  viewerOwnsAiSlot: boolean;
  registerAiHost: () => () => void;
  // LOOPS_ENABLED, read on the server by the root layout (lib/loops-enabled.ts).
  billingEnabled: boolean;
  loopsEnabled: boolean;
}

export const LayoutContext = createContext<LayoutContextType>({
  sidebarCollapsed: false,
  setSidebarCollapsed: () => {},
  headerContent: null,
  setHeaderContent: () => {},
  aiPanelOpen: false,
  setAiPanelOpen: () => {},
  aiContext: null,
  setAiContext: () => {},
  aiInitialSessionId: undefined,
  setAiInitialSessionId: () => {},
  openAiSession: () => {},
  hideAiButton: false,
  setHideAiButton: () => {},
  viewerOwnsAiSlot: false,
  registerAiHost: () => () => {},
  billingEnabled: false,
  loopsEnabled: false,
});

export function useLayout() {
  return useContext(LayoutContext);
}
