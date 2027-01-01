// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useLayoutEffect, useState } from "react";
import { useAiChatContext } from "@/features/ai-assistant/components/ai-chat-context";
import type { AIMessage } from "@/features/ai-assistant/types";
import type { useAiChat as useAiChatHook } from "@/features/ai-assistant/hooks/use-ai-chat";

// AppLayout renders the navbar button itself; everything heavy around it is
// irrelevant to the visibility logic under test.
const mocks = vi.hoisted(() => ({ pathname: "/projects/p1/traces" }));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
}));
// A stand-in rather than `null`: whether the rail is rendered at all is the
// thing the chrome-less tests below assert on.
vi.mock("./sidebar", () => ({
  Sidebar: ({ collapsed }: { collapsed: boolean }) => (
    <div data-testid="sidebar" data-collapsed={String(collapsed)} />
  ),
}));
vi.mock("@/lib/hooks/use-retention", () => ({
  useRetention: () => ({ retentionDays: 30 }),
}));
vi.mock("@/features/ai-assistant/hooks/use-demo-agent-access", () => ({
  useDemoAgentAccess: () => ({ readOnly: false, loading: false }),
}));

vi.mock("@/features/ai-assistant/hooks/use-ai-chat", () => ({
  useAiChat: () => {
    const [messages, setMessages] = useState<AIMessage[]>([
      { id: "m1", role: "user", content: "analyze this trace", timestamp: "2026-01-01" },
      { id: "m2", role: "assistant", content: "investigating...", timestamp: "2026-01-01" },
    ]);
    const [isStreaming] = useState(true);
    const handleSend = async (message: string) => {
      setMessages((prev) => [
        ...prev,
        { id: "m3", role: "user", content: message, timestamp: "2026-01-01" },
      ]);
    };
    return {
      messages,
      isStreaming,
      handleSend,
    } as unknown as ReturnType<typeof useAiChatHook>;
  },
}));

function MockAiPanel() {
  const { messages, isStreaming, handleSend } = useAiChatContext();
  return (
    <div data-testid="ai-panel">
      <span data-testid="stream-status">{isStreaming ? "streaming" : "idle"}</span>
      <span data-testid="msg-count">{messages.length}</span>
      <button
        data-testid="add-msg-btn"
        onClick={() =>
          void handleSend("followup", {
            model: "",
            provider: "",
            source: "system",
            adapter: "",
          })
        }
      >
        Add
      </button>
    </div>
  );
}

vi.mock("@/features/ai-assistant/components/ai-assistant-panel", () => ({
  AiAssistantPanel: () => <MockAiPanel />,
}));

vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => null,
}));

import { AppLayout } from "./app-layout";
import { useLayout } from "./layout-context";

// Observability pages flip hideAiButton off in a layout effect (see
// src/app/projects/[projectId]/traces/page.tsx); mirror that here so the
// navbar button's baseline state is "shown".
function ObservabilityPageStub({ children }: { children?: React.ReactNode }) {
  const { setHideAiButton } = useLayout();
  useLayoutEffect(() => {
    setHideAiButton(false);
    return () => setHideAiButton(true);
  }, [setHideAiButton]);
  return <>{children}</>;
}

// Stand-in for TraceViewerPanel/SessionDetailPanel: claims the AI slot on
// mount, releases it on unmount or when hostId changes.
function AiHostStub({ hostId }: { hostId?: string } = {}) {
  const { registerAiHost } = useLayout();
  useEffect(() => registerAiHost(), [registerAiHost, hostId]);
  return null;
}

function renderLayout(withHost: boolean) {
  return render(
    <AppLayout>
      <ObservabilityPageStub>{withHost && <AiHostStub />}</ObservabilityPageStub>
    </AppLayout>,
  );
}

function renderAt(pathname: string) {
  mocks.pathname = pathname;
  return render(
    <AppLayout>
      <div data-testid="page">page</div>
    </AppLayout>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.pathname = "/projects/p1/traces";
});

describe("AppLayout responsive navigation", () => {
  it("uses the compact sidebar on smaller screens and preserves a manual choice", () => {
    let onChange: (() => void) | undefined;
    const media = {
      matches: true,
      addEventListener: vi.fn((_event: string, listener: () => void) => {
        onChange = listener;
      }),
      removeEventListener: vi.fn(),
    };
    const matchMedia = vi.fn(() => media);
    vi.stubGlobal("matchMedia", matchMedia);

    const { unmount } = renderAt("/projects/p1/traces");
    const sidebar = within(screen.getByTestId("desktop-nav")).getByTestId("sidebar");
    const shell = screen.getByTestId("desktop-nav").parentElement!;
    expect(matchMedia).toHaveBeenCalledWith("(max-width: 1099px)");
    expect(sidebar.getAttribute("data-collapsed")).toBe("true");
    expect(shell.className).toContain("md:[--app-nav-w:3.5rem]");

    act(() => {
      media.matches = false;
      onChange?.();
    });
    expect(sidebar.getAttribute("data-collapsed")).toBe("false");
    act(() => {
      media.matches = true;
      onChange?.();
    });
    expect(sidebar.getAttribute("data-collapsed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(sidebar.getAttribute("data-collapsed")).toBe("false");
    expect(shell.className).toContain("md:[--app-nav-w:14rem]");
    expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeDefined();

    act(() => {
      media.matches = false;
      onChange?.();
      media.matches = true;
      onChange?.();
    });
    expect(sidebar.getAttribute("data-collapsed")).toBe("false");
    unmount();
    expect(media.removeEventListener).toHaveBeenCalledWith("change", onChange);
  });

  it("opens the mobile drawer and closes it with escape, the backdrop, or navigation", async () => {
    const { rerender } = renderAt("/projects/p1/traces");
    const trigger = () => screen.getByRole("button", { name: "Open navigation" });
    const open = () => fireEvent.click(trigger());

    open();
    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    // Modal: the page behind is hidden from assistive tech.
    expect(screen.queryByRole("button", { name: "Open navigation" })).toBeNull();
    expect(within(drawer).getByTestId("sidebar").getAttribute("data-collapsed")).toBe("false");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger()));

    open();
    fireEvent.click(screen.getByTestId("mobile-nav-backdrop"));
    expect(screen.queryByRole("dialog")).toBeNull();

    open();
    mocks.pathname = "/projects/p1/sessions";
    rerender(
      <AppLayout>
        <div data-testid="page">page</div>
      </AppLayout>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes the mobile drawer when the window widens past md", () => {
    const listeners = new Map<string, () => void>();
    const desktop = { matches: false };
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        get matches() {
          return query === "(min-width: 768px)" && desktop.matches;
        },
        addEventListener: (_event: string, listener: () => void) => listeners.set(query, listener),
        removeEventListener: vi.fn(),
      })),
    );

    renderAt("/projects/p1/traces");
    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    expect(screen.getByRole("dialog", { name: "Navigation" })).toBeDefined();

    act(() => {
      desktop.matches = true;
      listeners.get("(min-width: 768px)")?.();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("AppLayout chrome-less surfaces", () => {
  it("wraps an ordinary in-app page in the shell", () => {
    const { container } = renderAt("/projects/p1/traces");
    expect(container.querySelector("header")).not.toBeNull();
    expect(screen.queryByTestId("sidebar")).not.toBeNull();
    expect(screen.getByTestId("page")).toBeDefined();
  });

  it("renders a chrome-less surface with nothing around it", () => {
    // Everything the shell offers is a way off the page, and these surfaces
    // have one thing to do — so the page is handed through untouched. The
    // reason differs per route; see lib/chromeless-routes.
    const { container } = renderAt("/device");
    expect(container.querySelector("header")).toBeNull();
    expect(screen.queryByTestId("sidebar")).toBeNull();
    expect(screen.getByTestId("page")).toBeDefined();
  });

  it("renders onboarding with no shell, so it matches the surfaces around it", () => {
    // The mismatch this fixes: onboarding is the one step in the terminal
    // handoff that used to arrive wrapped in the rail, between a sign-in page
    // and a device-consent page that both render bare. The rail was also a live
    // exit from a flow holding a `?callbackUrl=` a terminal is polling on.
    const { container } = renderAt("/onboarding");
    expect(container.querySelector("header")).toBeNull();
    expect(screen.queryByTestId("sidebar")).toBeNull();
    expect(screen.getByTestId("page")).toBeDefined();
  });
});

describe("AppLayout navbar AI button", () => {
  it("shows the AI button on an observability page with no viewer open", () => {
    renderLayout(false);
    expect(screen.queryByTitle("AI Assistant")).not.toBeNull();
  });

  it("hides the AI button while a viewer panel owns the AI slot", () => {
    renderLayout(true);
    expect(screen.queryByTitle("AI Assistant")).toBeNull();
  });

  it("restores the AI button when the viewer panel unmounts", () => {
    const { rerender } = renderLayout(true);
    expect(screen.queryByTitle("AI Assistant")).toBeNull();
    rerender(
      <AppLayout>
        <ObservabilityPageStub />
      </AppLayout>,
    );
    expect(screen.queryByTitle("AI Assistant")).not.toBeNull();
  });
});

describe("AppLayout AI host management and assistant dismissal", () => {
  it("dismisses the assistant and clears context when an AI host unmounts", () => {
    let capturedLayout!: ReturnType<typeof useLayout>;
    function Inspector() {
      capturedLayout = useLayout();
      return null;
    }

    const { rerender } = render(
      <AppLayout>
        <Inspector />
        <AiHostStub hostId="trace-1" />
      </AppLayout>,
    );

    act(() => {
      capturedLayout.setAiPanelOpen(true);
      capturedLayout.setAiContext({ traceId: "trace-1" });
      capturedLayout.setAiInitialSessionId("session-1");
    });
    expect(capturedLayout.aiPanelOpen).toBe(true);
    expect(capturedLayout.aiContext).toEqual({ traceId: "trace-1" });
    expect(capturedLayout.aiInitialSessionId).toBe("session-1");

    // Unmount the host
    rerender(
      <AppLayout>
        <Inspector />
      </AppLayout>,
    );

    // Host unmount must close the panel and clear all AI context
    expect(capturedLayout.aiPanelOpen).toBe(false);
    expect(capturedLayout.aiContext).toBeNull();
    expect(capturedLayout.aiInitialSessionId).toBeUndefined();
  });

  it("dismisses the assistant and clears context when an AI host re-keys with a new ID", () => {
    let capturedLayout!: ReturnType<typeof useLayout>;
    function Inspector() {
      capturedLayout = useLayout();
      return null;
    }

    const { rerender } = render(
      <AppLayout>
        <Inspector />
        <AiHostStub hostId="trace-1" />
      </AppLayout>,
    );

    act(() => {
      capturedLayout.setAiPanelOpen(true);
      capturedLayout.setAiContext({ traceId: "trace-1" });
      capturedLayout.setAiInitialSessionId("session-1");
    });
    expect(capturedLayout.aiPanelOpen).toBe(true);

    // Switch to another item (trace-2)
    rerender(
      <AppLayout>
        <Inspector />
        <AiHostStub hostId="trace-2" />
      </AppLayout>,
    );

    // Re-keying releases the host slot and closes the assistant
    expect(capturedLayout.aiPanelOpen).toBe(false);
    expect(capturedLayout.aiContext).toBeNull();
    expect(capturedLayout.aiInitialSessionId).toBeUndefined();
  });

  it("preserves chat history and in-flight stream when the assistant is reopened", () => {
    let capturedLayout!: ReturnType<typeof useLayout>;
    function Inspector() {
      capturedLayout = useLayout();
      return null;
    }

    const { rerender } = render(
      <AppLayout>
        <Inspector />
        <AiHostStub hostId="trace-1" />
      </AppLayout>,
    );

    act(() => {
      capturedLayout.setAiPanelOpen(true);
    });
    expect(capturedLayout.aiPanelOpen).toBe(true);

    // Unmount the host - panel closes so it does not leak into the rail
    rerender(
      <AppLayout>
        <Inspector />
      </AppLayout>,
    );
    expect(capturedLayout.aiPanelOpen).toBe(false);
    expect(screen.queryByTestId("ai-panel")).toBeNull();

    // Reopen the assistant in the app rail
    act(() => {
      capturedLayout.setAiPanelOpen(true);
    });
    expect(capturedLayout.aiPanelOpen).toBe(true);

    // Panel is mounted in the rail and backed by the real AiChatProvider context
    expect(screen.getByTestId("ai-panel")).toBeDefined();
    expect(screen.getByTestId("stream-status").textContent).toBe("streaming");
    expect(screen.getByTestId("msg-count").textContent).toBe("2");

    // Send a message to mutate chat state in the real provider context
    fireEvent.click(screen.getByTestId("add-msg-btn"));
    expect(screen.getByTestId("msg-count").textContent).toBe("3");

    // Close the panel again (dismissal)
    act(() => {
      capturedLayout.setAiPanelOpen(false);
    });
    expect(screen.queryByTestId("ai-panel")).toBeNull();

    // Reopen the assistant and assert the mutated chat state and stream survive
    act(() => {
      capturedLayout.setAiPanelOpen(true);
    });
    expect(screen.getByTestId("ai-panel")).toBeDefined();
    expect(screen.getByTestId("stream-status").textContent).toBe("streaming");
    expect(screen.getByTestId("msg-count").textContent).toBe("3");
  });
});

describe("AppLayout openAiSession", () => {
  // The rail's state as a page reads it.
  function Rail() {
    const { aiPanelOpen, aiInitialSessionId } = useLayout();
    return <output data-testid="rail">{aiPanelOpen ? aiInitialSessionId : "closed"}</output>;
  }
  // A page that opens a session from its first effects, as a deep link does.
  function OpensOnMount({ sessionId }: { sessionId: string }) {
    const { openAiSession } = useLayout();
    useEffect(() => openAiSession(sessionId), [openAiSession, sessionId]);
    return null;
  }
  // A page that opens a session on a click.
  function OpensOnClick() {
    const { openAiSession } = useLayout();
    return <button onClick={() => openAiSession("sess-click")}>open</button>;
  }

  it("keeps a session a page opens on arrival, though the navigation reset runs after it", () => {
    const { rerender } = renderAt("/projects/p1/loops");
    mocks.pathname = "/projects/p1/loops/l1";
    rerender(
      <AppLayout>
        <Rail />
        <OpensOnMount sessionId="sess-7" />
      </AppLayout>,
    );
    expect(screen.getByTestId("rail").textContent).toBe("sess-7");
  });

  it("keeps a session opened on the first load too", () => {
    mocks.pathname = "/projects/p1/loops/l1";
    render(
      <AppLayout>
        <Rail />
        <OpensOnMount sessionId="sess-7" />
      </AppLayout>,
    );
    expect(screen.getByTestId("rail").textContent).toBe("sess-7");
  });

  it("still closes the rail on the next navigation", () => {
    mocks.pathname = "/projects/p1/loops/l1";
    const { rerender } = render(
      <AppLayout>
        <Rail />
        <OpensOnClick />
      </AppLayout>,
    );
    fireEvent.click(screen.getByRole("button", { name: "open" }));
    expect(screen.getByTestId("rail").textContent).toBe("sess-click");
    mocks.pathname = "/projects/p1/signals";
    rerender(
      <AppLayout>
        <Rail />
      </AppLayout>,
    );
    expect(screen.getByTestId("rail").textContent).toBe("closed");
  });
});
