// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";

// Radix calls these when it opens; jsdom doesn't have them.
window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
window.HTMLElement.prototype.scrollIntoView = vi.fn();

const press = {
  mouse: (el: Element) => fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" }),
  touch: (el: Element) => {
    fireEvent.pointerDown(el, { button: 0, pointerType: "touch" });
    fireEvent.click(el);
  },
};

function renderSelect({ fieldsetDisabled }: { fieldsetDisabled: boolean }) {
  const onPointerDown = vi.fn();
  const onClick = vi.fn();
  render(
    <fieldset disabled={fieldsetDisabled}>
      <Select defaultValue="10m">
        <SelectTrigger onPointerDown={onPointerDown} onClick={onClick}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="10m">Every 10m</SelectItem>
          <SelectItem value="2h">Every 2h</SelectItem>
        </SelectContent>
      </Select>
    </fieldset>,
  );
  return { trigger: screen.getByRole("combobox"), onPointerDown, onClick };
}

afterEach(cleanup);

describe.each(["mouse", "touch"] as const)("SelectTrigger pressed with a %s", (pointer) => {
  it("stays closed inside a disabled fieldset", () => {
    const { trigger } = renderSelect({ fieldsetDisabled: true });
    press[pointer](trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens when enabled, and still calls the caller's own handlers", () => {
    const { trigger, onPointerDown, onClick } = renderSelect({ fieldsetDisabled: false });
    press[pointer](trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(onPointerDown).toHaveBeenCalledOnce();
    expect(onClick).toHaveBeenCalledTimes(pointer === "touch" ? 1 : 0);
  });
});

it("leaves a disabled SelectTrigger hoverable, so its title and cursor show", () => {
  const { trigger } = renderSelect({ fieldsetDisabled: true });
  expect(trigger.className).not.toContain("pointer-events-none");
  expect(trigger.className).toContain("disabled:cursor-not-allowed");
});
