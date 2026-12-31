// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useVerificationChallenge } from "../turnstile";

const src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const loader = () => document.querySelector<HTMLScriptElement>('script[src="' + src + '"]');

function Form() {
  const challenge = useVerificationChallenge("test-site");
  return (
    <>
      {challenge.widget}
      <button disabled={!challenge.ready}>Continue</button>
    </>
  );
}

afterEach(() => {
  cleanup();
  delete window.turnstile;
  loader()?.remove();
  vi.useRealTimers();
});

it("recovers from script failures without leaving a stale token or widget", async () => {
  vi.useFakeTimers();
  render(<Form />);
  const submit = screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
  const retry = () => {
    expect(submit.disabled).toBe(true);
    expect(loader()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(loader()?.async).toBe(true);
  };
  await act(async () => {
    fireEvent.error(loader()!);
  });
  retry();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15000);
  });
  retry();
  // A successful download without the provider API must still allow retry.
  await act(async () => {
    fireEvent.load(loader()!);
  });
  retry();
  const widget = vi.fn().mockReturnValue("test-widget");
  const remove = vi.fn();
  window.turnstile = { render: widget, remove };
  await act(async () => {
    fireEvent.load(loader()!);
  });
  expect(widget).toHaveBeenCalledTimes(1);
  const callbacks = widget.mock.calls[0][1];
  act(() => callbacks.callback("token"));
  expect(submit.disabled).toBe(false);
  act(() => callbacks["expired-callback"]());
  expect(submit.disabled).toBe(true);
  expect(remove).toHaveBeenCalledWith("test-widget");
  expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
});
