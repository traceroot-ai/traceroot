import { describe, expect, it } from "vitest";
import { turnstileKeys } from "./captcha";

const cloud = { TRACEROOT_CLOUD_ENV: "staging", SIGNUP_GUARD_REDIS_URL: "redis://localhost" };
const keys = { TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET_KEY: "secret" };
it("keeps standalone and unconfigured cloud deployments unchanged", () => {
  expect(turnstileKeys(keys)).toBeNull();
  expect(turnstileKeys({ ...keys, TRACEROOT_CLOUD_ENV: "production" })).toBeNull();
});
describe("turnstileKeys", () => {
  it("is on only when both keys are set", () => {
    expect(
      turnstileKeys({ ...cloud, TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET_KEY: "secret" }),
    ).toEqual({
      siteKey: "site",
      secretKey: "secret",
    });
    // Either alone would reject every signup or render an unchecked widget.
    expect(turnstileKeys({ ...cloud, TURNSTILE_SITE_KEY: "site" })).toBeNull();
    expect(turnstileKeys({ ...cloud, TURNSTILE_SECRET_KEY: "secret" })).toBeNull();
    expect(
      turnstileKeys({ ...cloud, TURNSTILE_SITE_KEY: " ", TURNSTILE_SECRET_KEY: "secret" }),
    ).toBeNull();
    expect(turnstileKeys({})).toBeNull();
  });
});
