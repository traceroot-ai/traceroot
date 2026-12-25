import { describe, expect, it } from "vitest";
import { UPDATE_CONSENT_PATH, oauthConsentUpdateGuard } from "./consent-update-guard";

const [hook] = oauthConsentUpdateGuard().hooks.before;

describe("the consent update guard", () => {
  it("watches only the provider's update-consent endpoint", () => {
    expect(hook.matcher({ path: UPDATE_CONSENT_PATH } as never)).toBe(true);
    for (const path of [
      "/oauth2/consent",
      "/oauth2/get-consents",
      "/oauth2/delete-consent",
      "/oauth2/authorize",
      undefined,
    ]) {
      expect(hook.matcher({ path } as never)).toBe(false);
    }
  });

  it("refuses every update, whatever scopes it names", async () => {
    // The hook is a middleware endpoint; called directly it runs the handler.
    const run = hook.handler as unknown as (context: unknown) => Promise<unknown>;
    await expect(
      run({
        path: UPDATE_CONSENT_PATH,
        body: { id: "consent-1", update: { scopes: ["mcp:read", "mcp:write"] } },
        context: {},
      }),
    ).rejects.toMatchObject({ status: "FORBIDDEN" });
  });
});
