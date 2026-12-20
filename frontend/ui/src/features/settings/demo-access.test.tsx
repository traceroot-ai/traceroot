// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const state = vi.hoisted(() => ({
  workspace: undefined as { is_demo?: boolean; role?: string } | undefined,
  workspaceError: false,
  project: { workspace_id: "ws-demo" } as { workspace_id?: string } | undefined,
}));

vi.mock("@/features/workspaces/hooks", () => ({
  useWorkspace: () => ({
    data: state.workspace,
    error: state.workspaceError ? new Error("Workspace request failed") : null,
    isError: state.workspaceError,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/features/projects/hooks", () => ({
  useProject: () => ({ data: state.project, isError: false }),
}));
vi.mock("@/features/workspaces/components", () => ({ WorkspaceBreadcrumb: () => null }));
vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { projectSettingsAccess, workspaceSettingsAccess } from "./demo-access";
import { ProjectSettingsLayout, WorkspaceSettingsLayout } from "./scoped-settings-layout";
import type { ProjectSettingsTab, WorkspaceSettingsTab } from "./settings-layout";

const DEMO_VIEWER = { is_demo: true, role: "VIEWER" };
const DEMO_MEMBER = { is_demo: true, role: "MEMBER" };
const DEMO_ADMIN = { is_demo: true, role: "ADMIN" };
const OTHER_VIEWER = { is_demo: false, role: "VIEWER" };

const DENIED_WORKSPACE_TABS: WorkspaceSettingsTab[] = [
  "members",
  "model-providers",
  "integrations",
  "billing",
];
const DENIED_PROJECT_TABS: ProjectSettingsTab[] = ["accessKeys", "detectors", "notifications"];

afterEach(() => {
  cleanup();
  state.workspace = undefined;
  state.workspaceError = false;
});

describe("settings access", () => {
  it.each(DENIED_WORKSPACE_TABS)("denies the workspace %s tab to a demo viewer", (tab) => {
    for (const ws of [DEMO_VIEWER, DEMO_MEMBER]) {
      expect(workspaceSettingsAccess(tab, ws)).toMatchObject({
        mode: "denied",
        message: expect.stringContaining("demo"),
      });
    }
  });

  it.each(DENIED_PROJECT_TABS)("denies the project %s tab to a demo viewer", (tab) => {
    for (const ws of [DEMO_VIEWER, DEMO_MEMBER]) {
      expect(projectSettingsAccess(tab, ws)).toMatchObject({
        mode: "denied",
        message: expect.stringContaining("demo"),
      });
    }
  });

  it("makes the General pages read-only for a demo viewer", () => {
    expect(workspaceSettingsAccess("general", DEMO_VIEWER)).toEqual({
      mode: "read-only",
      scope: "workspace",
    });
    expect(projectSettingsAccess("general", DEMO_VIEWER)).toEqual({
      mode: "read-only",
      scope: "project",
    });
  });

  it("preserves full access outside the restricted tabs", () => {
    for (const ws of [DEMO_ADMIN, OTHER_VIEWER, { is_demo: false, role: "MEMBER" }, {}]) {
      for (const tab of ["general", ...DENIED_WORKSPACE_TABS] as WorkspaceSettingsTab[]) {
        expect(workspaceSettingsAccess(tab, ws)).toMatchObject({ mode: "full" });
      }
      for (const tab of ["general", ...DENIED_PROJECT_TABS] as ProjectSettingsTab[]) {
        expect(projectSettingsAccess(tab, ws)).toMatchObject({
          mode:
            (tab === "detectors" || tab === "notifications") &&
            (!("role" in ws) || ws.role !== "ADMIN")
              ? "read-only"
              : "full",
        });
      }
    }
  });

  it("waits until the membership is known", () => {
    expect(workspaceSettingsAccess("members", undefined)).toEqual({ mode: "loading" });
  });
});

const PAGE = (
  <>
    <label>
      Name
      <input defaultValue="Acme" />
    </label>
    <button type="button">Save</button>
    <p>Page content</p>
  </>
);

function renderWorkspacePage(tab: WorkspaceSettingsTab) {
  return render(
    <WorkspaceSettingsLayout workspaceId="ws-demo" tab={tab}>
      {PAGE}
    </WorkspaceSettingsLayout>,
  );
}

function renderProjectPage(tab: ProjectSettingsTab) {
  return render(
    <ProjectSettingsLayout projectId="proj-1" tab={tab}>
      {PAGE}
    </ProjectSettingsLayout>,
  );
}

describe("the settings layouts for a demo viewer", () => {
  it("keeps every menu item and shows a demo settings explanation instead of the page", () => {
    state.workspace = DEMO_VIEWER;
    renderWorkspacePage("members");

    for (const tab of ["General", "Members", "Model providers", "Integrations", "Billing"]) {
      expect(screen.getByRole("link", { name: tab })).toBeTruthy();
    }
    expect(screen.getByText("Demo workspace settings")).toBeTruthy();
    expect(
      screen.getByText(
        "The member list is not available in this demo workspace. You can manage members in your own workspace.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Page content")).toBeNull();
  });

  it("reads the membership through the project and denies the detector settings", () => {
    state.workspace = DEMO_VIEWER;
    renderProjectPage("detectors");

    for (const tab of ["General", "API keys", "Detectors"]) {
      expect(screen.getByRole("link", { name: tab })).toBeTruthy();
    }
    expect(screen.getByRole("link", { name: "Workspace" }).getAttribute("href")).toBe(
      "/workspaces/ws-demo/settings/general",
    );
    expect(screen.getByText("Demo project settings")).toBeTruthy();
    expect(screen.queryByText("Page content")).toBeNull();
  });

  it("shows the General page with every input and button disabled", () => {
    state.workspace = DEMO_VIEWER;
    renderWorkspacePage("general");

    expect(screen.getByText("Page content")).toBeTruthy();
    expect(
      (screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).matches(":disabled"),
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).matches(":disabled"),
    ).toBe(true);
  });

  it("renders nothing until the membership is known", () => {
    renderWorkspacePage("members");
    expect(screen.queryByText("Page content")).toBeNull();
    expect(screen.queryByText("Demo workspace settings")).toBeNull();
  });
});

describe("the settings layouts when the workspace cannot be read", () => {
  it("offers a retry and hides the workspace tab controls", () => {
    state.workspaceError = true;
    renderWorkspacePage("members");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Page content")).toBeNull();
  });

  it("lets project settings handle a workspace lookup failure as before", () => {
    state.workspaceError = true;
    renderProjectPage("general");
    expect(screen.getByText("Page content")).toBeTruthy();
    expect(screen.queryByTestId("settings-read-only")).toBeNull();
  });

  it("keeps detector controls available when the workspace request fails", () => {
    state.workspaceError = true;
    renderProjectPage("detectors");
    expect(screen.getByText("Page content")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" }).matches(":disabled")).toBe(false);
    expect(screen.queryByTestId("settings-read-only")).toBeNull();
  });
});

describe("detector settings access", () => {
  it.each(["VIEWER", "MEMBER"])("makes the page read-only for a %s", (role) => {
    state.workspace = { is_demo: false, role };
    renderProjectPage("detectors");
    expect(screen.getByText("Only workspace admins can change these settings.")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Name" }).matches(":disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Save" }).matches(":disabled")).toBe(true);
  });

  it.each([false, true])("allows admins to edit (demo: %s)", (is_demo) => {
    state.workspace = { is_demo, role: "ADMIN" };
    renderProjectPage("detectors");
    expect(screen.getByRole("button", { name: "Save" }).matches(":disabled")).toBe(false);
    expect(screen.queryByText(/only workspace admins/i)).toBeNull();
  });

  it("makes notification settings read-only for a member", () => {
    expect(projectSettingsAccess("notifications", { is_demo: false, role: "MEMBER" })).toEqual({
      mode: "read-only",
      message: "Only workspace admins can change these settings.",
    });
  });

  it("waits for membership before displaying detector settings", () => {
    renderProjectPage("detectors");
    expect(screen.queryByText("Page content")).toBeNull();
  });
});

describe.each([
  ["a demo admin", DEMO_ADMIN],
  ["a viewer of another workspace", OTHER_VIEWER],
])("the settings layouts for %s", (_who, workspace) => {
  it.each(["workspace", "project"] as const)(
    "show the %s page as before, with working controls",
    (scope) => {
      state.workspace = workspace;
      if (scope === "workspace") renderWorkspacePage("members");
      else renderProjectPage("accessKeys");

      expect(screen.queryByText(`Demo ${scope} settings`)).toBeNull();
      expect(screen.getByText("Page content")).toBeTruthy();
      expect(
        (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).matches(":disabled"),
      ).toBe(false);
      expect(screen.queryByTestId("settings-read-only")).toBeNull();
    },
  );
});
