import { beforeEach, describe, expect, it, vi } from "vitest";

const readProjectSelection = vi.fn();
const requireProjectAccess = vi.fn();
vi.mock("@/lib/oauth/project-selection", () => ({
  readProjectSelection: (...a: unknown[]) => readProjectSelection(...a),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireProjectAccess: (...a: unknown[]) => requireProjectAccess(...a),
}));
vi.mock("@traceroot/core", () => ({
  prisma: { workspace: { findUnique: async () => ({ name: "Acme" }) } },
}));

import { loadProjectSelection } from "./load-project-selection";

const session = { session: { id: "s1" }, user: { id: "u1" } };

beforeEach(() => {
  vi.clearAllMocks();
  readProjectSelection.mockResolvedValue("p1");
  requireProjectAccess.mockResolvedValue({
    project: { id: "p1", name: "billing", workspaceId: "w1" },
    membership: { workspaceId: "w1", userId: "u1", role: "VIEWER" },
  });
});

describe("loadProjectSelection", () => {
  it("names the chosen project, its workspace and the user's role there", async () => {
    await expect(loadProjectSelection(session)).resolves.toEqual({
      projectId: "p1",
      projectName: "billing",
      workspaceName: "Acme",
      role: "VIEWER",
    });
    expect(requireProjectAccess).toHaveBeenCalledWith("u1", "p1");
  });

  it("has nothing for an impersonated session, without reading the choice", async () => {
    await expect(
      loadProjectSelection({ ...session, session: { id: "s1", impersonatedBy: "staff" } }),
    ).resolves.toBeNull();
    expect(readProjectSelection).not.toHaveBeenCalled();
  });

  it("has nothing when no project is chosen or the user lost access to it", async () => {
    readProjectSelection.mockResolvedValueOnce(null);
    await expect(loadProjectSelection(session)).resolves.toBeNull();
    requireProjectAccess.mockResolvedValueOnce({ error: {} });
    await expect(loadProjectSelection(session)).resolves.toBeNull();
    await expect(loadProjectSelection(null)).resolves.toBeNull();
  });
});
