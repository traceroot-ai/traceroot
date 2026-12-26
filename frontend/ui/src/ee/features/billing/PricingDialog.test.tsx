// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const layout = vi.hoisted(() => ({ loopsEnabled: true }));
vi.mock("@/components/layout/layout-context", () => ({ useLayout: () => layout }));
vi.mock("./api", () => ({ createCheckoutSession: vi.fn(), changePlan: vi.fn() }));

import { PlanType } from "@traceroot/core";
import { changePlan } from "./api";
import { PricingDialog } from "./PricingDialog";

beforeEach(() => {
  layout.loopsEnabled = true;
});
afterEach(cleanup);

const open = () => render(<PricingDialog open onOpenChange={() => {}} workspaceId="ws-1" />);

describe("PricingDialog", () => {
  it("lists the plans' loop runs while loops are on", () => {
    open();
    expect(screen.getByText("30 loop runs / month")).toBeTruthy();
    expect(screen.getByText("Unlimited detector and loop runs")).toBeTruthy();
  });

  it("drops the loop lines, keeping unlimited detector runs, where loops are switched off", () => {
    layout.loopsEnabled = false;
    open();
    expect(screen.queryByText(/loop/i)).toBeNull();
    expect(screen.getByText("100 detector runs / month")).toBeTruthy();
    expect(screen.getByText("Unlimited detector runs")).toBeTruthy();
  });

  it("shows why an upgrade did not go through and stays open", async () => {
    const message = "Upgrade is pending — the payment has not gone through yet.";
    vi.mocked(changePlan).mockResolvedValue({ success: false, message });
    const onOpenChange = vi.fn();
    render(
      <PricingDialog
        open
        onOpenChange={onOpenChange}
        workspaceId="ws-1"
        currentPlan={PlanType.STARTER}
        hasSubscription
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /upgrade/i }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(changePlan).toHaveBeenCalledWith("ws-1", PlanType.PRO);
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
