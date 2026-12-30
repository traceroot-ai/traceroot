import { afterEach, expect, it, vi } from "vitest";
import { checkMailbox } from "./mailbox-risk";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const address = "someone+fixture@example.test";
it("keeps credentials and the plus address in a form body and omits client metadata", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(
      Response.json({ address, status: "invalid", sub_status: "mailbox_not_found" }),
    );
  vi.stubGlobal("fetch", fetch);
  expect(await checkMailbox(address, "test-key")).toBe("missing");
  const [url, request] = fetch.mock.calls[0];
  expect(url).toBe("https://api-us.zerobounce.net/v2/validate");
  expect(request).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
  expect(Object.fromEntries(request.body)).toEqual({ email: address, api_key: "test-key" });
  expect(String(request.body)).toContain("%2B");
});
it.each([
  { address, status: "catch-all" },
  { address, status: "unknown", sub_status: "mail_server_temporary_error" },
  { address, status: "invalid", sub_status: "mailbox_quota_exceeded" },
  { address, status: "valid" },
  { address: "different@example.test", status: "invalid", sub_status: "mailbox_not_found" },
  { error: "no credits" },
])("does not infer a missing mailbox from %j", async (result) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(result)));
  expect(await checkMailbox(address, "test-key")).not.toBe("missing");
});
it("treats an outage as indeterminate and never logs request details", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error(address + " private-key")));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await checkMailbox(address, "private-key")).toBe("unknown");
  expect(warn.mock.calls).toEqual([["[signup] mailbox check unavailable"]]);
});
