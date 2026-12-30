// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Redeem } from "./redeem";
const api = vi.hoisted(() => ({ getWorkspaces: vi.fn(), createWorkspace: vi.fn() }));
vi.mock("@/lib/api", () => api);
vi.mock("@/features/onboarding/use-switch-account", () => ({ useSwitchAccount: () => ({}) }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const admin = { id: "one", role: "ADMIN", name: "Example" };
const terms = { regular: 20000, due: 16000, months: 2, plan: "pro", percent: 20 };
function mount(responses: unknown[], workspaces: object[] = [admin]) {
  api.getWorkspaces.mockResolvedValue(workspaces);
  const post = vi.fn(async () => Response.json(responses.shift()));
  vi.stubGlobal("fetch", post);
  render(<Redeem email="admin@example.test" />);
  return post;
}
it("renders cents as dollars and continues without resending the code", async () => {
  const post = mount([{}, { review: "ref", terms }, { error: "Offer changed" }]);
  const input = await screen.findByLabelText("Promo code");
  fireEvent.change(input, { target: { value: "test" } });
  fireEvent.click(screen.getByText("Review offer"));
  await screen.findByText("$160.00 USD");
  screen.getByText(/Percentage discounts also apply to event blocks/);
  screen.getByText(/\$200.00 per month from month 3/);
  fireEvent.click(screen.getByText("Continue to Checkout"));
  await screen.findByText("Offer changed");
  expect(post).toHaveBeenLastCalledWith(
    "/api/billing/redeem",
    expect.objectContaining({
      body: JSON.stringify({ action: "continue", workspaceId: "one", review: "ref" }),
    }),
  );
  fireEvent.click(screen.getByText("Try another code"));
  expect((screen.getByLabelText("Promo code") as HTMLInputElement).value).toBe("");
});
it("excludes demo, shows ineligibility reasons only inside the dropdown, and requires a choice for multiple admins", async () => {
  Element.prototype.scrollIntoView ??= () => {};
  mount(
    [{}, {}, { error: "Already on Enterprise plan." }],
    [
      { id: "three", role: "MEMBER", name: "Team" },
      admin,
      { ...admin, id: "two" },
      { ...admin, id: "ent", name: "Enterprise Org" },
      { ...admin, id: "demo", is_demo: true },
    ],
  );
  const trigger = await screen.findByRole("combobox", { name: "Workspace" });
  await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
  // Closed dropdown keeps ineligible explanations out of the card body.
  expect(screen.queryByText("Admin role required.")).toBeNull();
  expect(screen.queryByText("Already on Enterprise plan.")).toBeNull();
  expect(screen.queryByLabelText("Promo code")).toBeNull();

  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  await screen.findByText("Admin role required.");
  screen.getByText("Already on Enterprise plan.");
  expect(screen.queryByText(/· demo/)).toBeNull();
  const memberItem = screen.getByRole("option", { name: /Team/ });
  const enterpriseItem = screen.getByRole("option", { name: /Enterprise Org/ });
  expect(memberItem.getAttribute("data-disabled")).not.toBeNull();
  expect(enterpriseItem.getAttribute("data-disabled")).not.toBeNull();

  fireEvent.click(screen.getByRole("option", { name: "Example · two" }));
  await screen.findByLabelText("Promo code");
  fireEvent.click(screen.getByText("Create a workspace"));
  api.createWorkspace.mockRejectedValueOnce(new Error());
  fireEvent.change(screen.getByLabelText("Workspace name"), { target: { value: "New" } });
  fireEvent.click(screen.getByText("Create"));
  await screen.findByText(/Could not create workspace/);
});

it("prompts to create a workspace when every existing workspace is ineligible", async () => {
  mount([{ error: "Already on Enterprise plan." }], [{ ...admin, name: "Enterprise Org" }]);
  await screen.findByText(/No eligible workspaces available/);
  expect(screen.queryByLabelText("Promo code")).toBeNull();
});
it("resumes a zero-dollar checkout or releases it without another code", async () => {
  const post = mount([
    { attempt: "id", terms: { ...terms, plan: "starter", regular: 3000, due: 0, percent: 100 } },
    { error: "Retry" },
    {},
  ]);
  await screen.findByText("$0.00 USD");
  screen.getByText(/\$30.00 per month/);
  fireEvent.click(screen.getByText("Resume checkout"));
  await screen.findByText("Retry");
  fireEvent.click(screen.getByText("Release checkout"));
  await waitFor(() => screen.getByLabelText("Promo code"));
  expect(post).toHaveBeenCalledTimes(3);
  expect(post).toHaveBeenLastCalledWith(
    "/api/billing/redeem",
    expect.objectContaining({
      body: JSON.stringify({ action: "release", workspaceId: "one", attempt: "id" }),
    }),
  );
});
