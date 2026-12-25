// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createContext, useContext, type ReactNode } from "react";

const OpenContext = createContext<{ open: boolean; change: (value: boolean) => void }>({
  open: false,
  change: () => {},
});

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    children,
    onOpenChange,
    open,
  }: {
    children: ReactNode;
    onOpenChange: (value: boolean) => void;
    open: boolean;
  }) => (
    <OpenContext.Provider value={{ open, change: onOpenChange }}>{children}</OpenContext.Provider>
  ),
  DialogTrigger: ({ children }: { children: ReactNode }) => {
    const setOpen = useContext(OpenContext);
    return <div onClick={() => setOpen.change(true)}>{children}</div>;
  },
  DialogContent: ({ children }: { children: ReactNode }) =>
    useContext(OpenContext).open ? <div>{children}</div> : null,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

import { TraceShareButton } from "./TraceShareButton";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("creates, copies and revokes a link", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ links: [] }))
    .mockResolvedValueOnce(Response.json({ path: "/share/trace/token" }))
    .mockResolvedValueOnce(Response.json({ revoked: true }));
  const copy = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: copy } });
  const view = render(<TraceShareButton projectId="p1" traceId="t1" />);
  fireEvent.click(view.getByRole("button", { name: "Share" }));
  fireEvent.click(await view.findByText("Create read-only link"));
  await waitFor(() => expect(view.getByLabelText("Share link")).toBeTruthy());
  expect(fetchMock).toHaveBeenCalledWith("/api/projects/p1/traces/t1/share", {
    method: "POST",
  });
  fireEvent.click(view.getByText("Copy"));
  await waitFor(() => expect(view.getByRole("status").textContent).toBe("Link copied."));
  expect(copy).toHaveBeenCalledWith(new URL("/share/trace/token", window.location.origin).href);
  fireEvent.click(view.getByText("Revoke all links"));
  await waitFor(() => expect(view.getByRole("status").textContent).toContain("revoked"));
  expect(fetchMock).toHaveBeenCalledWith("/api/projects/p1/traces/t1/share", {
    method: "DELETE",
  });
});

it("shows an error when link creation is refused", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ links: [] }))
      .mockResolvedValueOnce(Response.json({}, { status: 429 })),
  );
  const view = render(<TraceShareButton projectId="p1" traceId="t1" />);
  fireEvent.click(view.getByRole("button", { name: "Share" }));
  fireEvent.click(await view.findByText("Create read-only link"));
  await waitFor(() => expect(view.getByRole("status").textContent).toContain("Could not update"));
});

it("loads existing links when opened", async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ links: [{ createdAt: "now" }] }));
  vi.stubGlobal("fetch", fetchMock);
  const view = render(<TraceShareButton projectId="p1" traceId="t1" />);
  fireEvent.click(view.getByText("Share"));
  await waitFor(() => expect(view.getByText("Revoke all links")).toBeTruthy());
  expect(fetchMock).toHaveBeenCalledWith("/api/projects/p1/traces/t1/share", {
    method: "GET",
    cache: "no-store",
  });
});

it("offers manual copying when the clipboard is unavailable", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ links: [] }))
      .mockResolvedValueOnce(Response.json({ path: "/share/trace/token" })),
  );
  vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
  const view = render(<TraceShareButton projectId="p1" traceId="t1" />);
  fireEvent.click(view.getByRole("button", { name: "Share" }));
  fireEvent.click(await view.findByText("Create read-only link"));
  fireEvent.click(await view.findByText("Copy"));
  await waitFor(() => expect(view.getByRole("status").textContent).toContain("Select the link"));
});
