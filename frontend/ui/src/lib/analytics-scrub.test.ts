import { describe, expect, it } from "vitest";
import type { CaptureResult } from "posthog-js";
import { scrubCaptureResult, scrubUrl } from "./analytics-scrub";

const RESET = "https://app.traceroot.ai/auth/reset-password?token=SECRET123";
const GITHUB_CONFIRM =
  "https://app.traceroot.ai/auth/github/confirm?code=OAUTH123&installation_id=456&setup_action=install";
const event = (name: string, properties: Record<string, unknown>, extra = {}) =>
  ({ uuid: "u", event: name, properties, ...extra }) as unknown as CaptureResult;

describe("scrubUrl", () => {
  it.each([
    [RESET, "https://app.traceroot.ai/auth/reset-password"],
    [
      "https://app.traceroot.ai/invites/accept?token=abc&utm_source=mail",
      "https://app.traceroot.ai/invites/accept?utm_source=mail",
    ],
    [
      "https://app.traceroot.ai/projects/p1/traces?traceId=t1",
      "https://app.traceroot.ai/projects/p1/traces?traceId=t1",
    ],
    ["/auth/reset-password?token=x", "/auth/reset-password"],
    ["/invites/accept?token=x&ref=mail#top", "/invites/accept?ref=mail#top"],
    ["?token=x", ""],
    [
      "https://app.traceroot.ai/auth/reset-password?%74oken=SECRET123",
      "https://app.traceroot.ai/auth/reset-password",
    ],
    ["/auth/reset-password?%74oken=SECRET123&x=1", "/auth/reset-password?x=1"],
    ["?token=x&step=2", "?step=2"],
    ["/projects/p1/traces?traceId=t1", "/projects/p1/traces?traceId=t1"],
    [
      GITHUB_CONFIRM,
      "https://app.traceroot.ai/auth/github/confirm?installation_id=456&setup_action=install",
    ],
    ["/auth/github/confirm?code=x&state=y", "/auth/github/confirm"],
    ["a sentence that mentions token=x", "a sentence that mentions token=x"],
    ["not a url", "not a url"],
    [42, 42],
  ])("%j → %j", (input, output) => {
    expect(scrubUrl(input)).toBe(output);
  });
});

describe("scrubCaptureResult", () => {
  it("removes the token from a page view on the reset page, and keeps the event", () => {
    const result = scrubCaptureResult(
      event("$pageview", { $current_url: RESET, $pathname: "/auth/reset-password" }),
      RESET,
    );
    expect(result?.event).toBe("$pageview");
    expect(result?.properties).toEqual({
      $current_url: "https://app.traceroot.ai/auth/reset-password",
      $pathname: "/auth/reset-password",
    });
    expect(JSON.stringify(result)).not.toContain("SECRET123");
  });

  it("removes the OAuth code from a GitHub confirmation page view", () => {
    const result = scrubCaptureResult(
      event("$pageview", {
        $current_url: GITHUB_CONFIRM,
        $pathname: "/auth/github/confirm",
      }),
      GITHUB_CONFIRM,
    );
    expect(result?.event).toBe("$pageview");
    expect(JSON.stringify(result)).not.toContain("OAUTH123");
    expect(result?.properties).toMatchObject({
      $current_url: expect.not.stringContaining("code="),
      $pathname: "/auth/github/confirm",
    });
  });

  it("removes it from page leaves, clicks, the referrer and the person's first URL", () => {
    for (const name of ["$pageleave", "$autocapture", "$pageview"]) {
      const result = scrubCaptureResult(
        event(
          name,
          {
            $current_url: RESET,
            $referrer: RESET,
            $prev_pageview_pathname: "/auth/reset-password",
          },
          { $set_once: { $initial_current_url: RESET, $initial_referrer: RESET } },
        ),
        "https://app.traceroot.ai/auth/sign-in",
      );
      expect(JSON.stringify(result)).not.toContain("SECRET123");
    }
  });

  it("removes it however deeply a URL is nested, and in relative URLs", () => {
    const result = scrubCaptureResult(
      event("$autocapture", {
        $elements: [{ attr__href: "/auth/reset-password?token=SECRET123", tag_name: "a" }],
        nested: { deeper: [{ url: RESET }, { path: "/auth/reset-password?token=SECRET123" }] },
      }),
      "https://app.traceroot.ai/auth/sign-in",
    );
    expect(JSON.stringify(result)).not.toContain("SECRET123");
    expect((result?.properties.$elements as { tag_name: string }[])[0].tag_name).toBe("a");
  });

  it("leaves an ordinary event as it was", () => {
    const properties = {
      $current_url: "https://app.traceroot.ai/projects/p1/traces?traceId=t1",
      $referrer: "https://www.google.com/",
      plan: "free",
    };
    const result = scrubCaptureResult(event("$pageview", { ...properties }));
    expect(result?.properties).toEqual(properties);
  });

  it("does not send replay snapshots taken while the address bar holds a token", () => {
    expect(scrubCaptureResult(event("$snapshot", { $snapshot_data: [] }), RESET)).toBeNull();
  });

  it("does not send replay snapshots from the GitHub confirmation page", () => {
    expect(
      scrubCaptureResult(event("$snapshot", { $snapshot_data: [] }), GITHUB_CONFIRM),
    ).toBeNull();
  });

  it("sends replay snapshots on other pages", () => {
    const snapshot = event("$snapshot", { $snapshot_data: [] });
    expect(scrubCaptureResult(snapshot, "https://app.traceroot.ai/workspaces")).toBe(snapshot);
  });

  it("passes on a dropped event", () => {
    expect(scrubCaptureResult(null)).toBeNull();
  });
});
