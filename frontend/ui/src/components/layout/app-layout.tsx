"use client";

import { useState, useEffect, useCallback, useRef, ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Sidebar } from "./sidebar";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { DialogOverlay } from "@/components/ui/dialog";
import {
  Drawer,
  DrawerContent,
  DrawerPortal,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer";
import { Menu, PanelLeft } from "lucide-react";
import { DOMAIN_ICONS } from "@/components/icons/domain-icons";
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from "@/components/ui/resizable";
import { isChromelessRoute } from "@/lib/chromeless-routes";
import { cn } from "@/lib/utils";
import { AiAssistantPanel } from "@/features/ai-assistant/components/ai-assistant-panel";
import { AiChatProvider } from "@/features/ai-assistant/components/ai-chat-context";
import type { AiTraceContext } from "@/features/ai-assistant/types";
import { LayoutContext } from "./layout-context";

// Between the mobile drawer (md, 768px) and a roomy desktop the full sidebar costs too much width.
const COMPACT_NAV_QUERY = "(max-width: 1099px)";

export function AppLayout({
  children,
  billingEnabled = false,
  loopsEnabled = false,
}: {
  children: React.ReactNode;
  billingEnabled?: boolean;
  loopsEnabled?: boolean;
}) {
  // Three navigation stages follow the window: a permanent sidebar, an icon rail below
  // COMPACT_NAV_QUERY, and an off-canvas drawer below md (768px). An explicit toggle by the
  // user wins over the rail until the page is reloaded.
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const [compactViewport, setCompactViewport] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const sidebarCollapsed = userCollapsed ?? compactViewport;
  const setSidebarCollapsed = useCallback((collapsed: boolean) => setUserCollapsed(collapsed), []);
  const [headerContent, setHeaderContent] = useState<ReactNode>(null);
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const [aiContext, setAiContext] = useState<AiTraceContext | null>(null);
  const [aiInitialSessionId, setAiInitialSessionId] = useState<string | undefined>(undefined);
  const [hideAiButton, setHideAiButton] = useState(true);
  const [aiHostRefCount, setAiHostRefCount] = useState(0);
  const pathname = usePathname();
  // The path a session was opened on by openAiSession, until the next navigation reset.
  const sessionOpenedOn = useRef<string | null>(null);

  const openAiSession = useCallback(
    (sessionId: string) => {
      sessionOpenedOn.current = pathname;
      setAiContext(null);
      setAiInitialSessionId(sessionId);
      setAiPanelOpen(true);
    },
    [pathname],
  );

  // Close the global AI panel whenever the user navigates. A parent effect runs
  // after the new page's own, so a session that page just opened is kept.
  // NOTE: do NOT reset hideAiButton here. Observability pages own that flag.
  useEffect(() => {
    setMobileNavOpen(false);
    const openedHere = sessionOpenedOn.current === pathname;
    sessionOpenedOn.current = null;
    if (openedHere) return;
    setAiPanelOpen(false);
    setAiContext(null);
    setAiInitialSessionId(undefined);
  }, [pathname]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(COMPACT_NAV_QUERY);
    const sync = () => setCompactViewport(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  // The drawer is md:hidden; left open past md it would be an invisible modal locking the page.
  useEffect(() => {
    if (!mobileNavOpen || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const close = () => mq.matches && setMobileNavOpen(false);
    mq.addEventListener("change", close);
    return () => mq.removeEventListener("change", close);
  }, [mobileNavOpen]);

  const registerAiHost = useCallback(() => {
    setAiHostRefCount((c) => c + 1);
    return () => setAiHostRefCount((c) => Math.max(0, c - 1));
  }, []);

  const viewerOwnsAiSlot = aiHostRefCount > 0;

  const isObservabilityPage = /^\/projects\/[^/]+\/(traces|users|sessions)(\/|$)/.test(pathname);
  // Viewer panels (trace / session detail) carry their own AI Assistant
  // button, so the navbar copy would duplicate it — visibly so in fullscreen,
  // where the panel sits below the header instead of covering it. Step aside
  // while any viewer owns the AI slot; the button returns when it unmounts.
  const showAiButton = isObservabilityPage && !hideAiButton && !viewerOwnsAiSlot;
  const projectIdMatch = pathname.match(/^\/projects\/([^/]+)/);
  const projectId = projectIdMatch?.[1];

  // Some surfaces render on their own, with no shell (sidebar, header, user
  // menu) around them. Which ones — and the reason for each, because they
  // differ — is in lib/chromeless-routes.
  if (isChromelessRoute(pathname)) {
    return <>{children}</>;
  }

  const showAppRailAi = aiPanelOpen && !viewerOwnsAiSlot;

  return (
    <LayoutContext.Provider
      value={{
        sidebarCollapsed,
        setSidebarCollapsed,
        headerContent,
        setHeaderContent,
        aiPanelOpen,
        setAiPanelOpen,
        aiContext,
        setAiContext,
        aiInitialSessionId,
        setAiInitialSessionId,
        openAiSession,
        hideAiButton,
        setHideAiButton,
        viewerOwnsAiSlot,
        registerAiHost,
        billingEnabled,
        loopsEnabled,
      }}
    >
      <AiChatProvider
        projectId={projectId}
        initialContext={aiContext}
        initialSessionId={aiInitialSessionId}
      >
        {/* Modal so the mobile nav traps focus and returns it to the trigger. */}
        <Drawer modal open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
          {/* Shell sizes for fullscreen overlays; nav width mirrors Sidebar's w-14 / w-56, 0 below md. */}
          <div
            className={cn(
              "flex h-dvh overflow-hidden [--app-header-h:2.75rem] [--app-nav-w:0px]",
              sidebarCollapsed ? "md:[--app-nav-w:3.5rem]" : "md:[--app-nav-w:14rem]",
            )}
          >
            <div data-testid="desktop-nav" className="hidden md:block">
              <Sidebar collapsed={sidebarCollapsed} />
            </div>
            <DrawerPortal>
              <DialogOverlay
                data-testid="mobile-nav-backdrop"
                className="bg-foreground/40 md:hidden"
                onClick={() => setMobileNavOpen(false)}
              />
            </DrawerPortal>
            <DrawerContent
              side="left"
              width="w-auto"
              hideClose
              aria-describedby={undefined}
              className="border-r-0 md:hidden"
            >
              <DrawerTitle className="sr-only">Navigation</DrawerTitle>
              <Sidebar collapsed={false} />
            </DrawerContent>

            <ResizablePanelGroup
              orientation="horizontal"
              className="min-w-0 flex-1 overflow-hidden"
            >
              <ResizablePanel
                id="main-content"
                minSize="0px"
                className="flex min-w-0 flex-col overflow-hidden"
              >
                {/* Top header bar */}
                <header className="flex h-[var(--app-header-h)] shrink-0 items-center gap-1 border-b bg-background px-3">
                  <TooltipProvider delayDuration={150}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <DrawerTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 shrink-0 md:hidden"
                            aria-label="Open navigation"
                          >
                            <Menu className="h-4 w-4" />
                          </Button>
                        </DrawerTrigger>
                      </TooltipTrigger>
                      <TooltipContent>Open navigation</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="mr-1 hidden h-7 w-7 shrink-0 md:inline-flex"
                          aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                          onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
                        >
                          <PanelLeft className="h-4 w-4" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>
                        {sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>

                  {headerContent}

                  {showAiButton && (
                    <div className="ml-auto">
                      <TooltipProvider delayDuration={150}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 shrink-0"
                              onClick={() => {
                                if (aiPanelOpen) setAiContext(null);
                                setAiInitialSessionId(undefined);
                                setAiPanelOpen(!aiPanelOpen);
                              }}
                              aria-label="AI Assistant"
                            >
                              <DOMAIN_ICONS.assistant className="h-4 w-4" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>AI Assistant</TooltipContent>
                        </Tooltip>
                      </TooltipProvider>
                    </div>
                  )}
                </header>

                <main className="min-h-0 flex-1 overflow-auto">{children}</main>
              </ResizablePanel>

              {showAppRailAi && (
                <>
                  <ResizableHandle />
                  <ResizablePanel
                    id="app-ai-panel"
                    defaultSize="400px"
                    minSize="280px"
                    maxSize="520px"
                    groupResizeBehavior="preserve-pixel-size"
                    className="min-w-0 border-border"
                  >
                    <AiAssistantPanel
                      projectId={projectId}
                      onClose={() => {
                        setAiPanelOpen(false);
                        setAiContext(null);
                        setAiInitialSessionId(undefined);
                      }}
                    />
                  </ResizablePanel>
                </>
              )}
            </ResizablePanelGroup>
          </div>
        </Drawer>
      </AiChatProvider>
    </LayoutContext.Provider>
  );
}
