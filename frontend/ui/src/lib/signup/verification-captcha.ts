import { captcha } from "better-auth/plugins";
import { turnstileKeys, TURNSTILE_ACTION } from "./captcha";
import { verificationPaths } from "./verification-limit";

export function verificationCaptcha(
  config: Parameters<typeof turnstileKeys>[0] & { BETTER_AUTH_URL: string },
) {
  const keys = turnstileKeys(config);
  if (!keys) return [] as const;
  return [
    captcha({
      provider: "cloudflare-turnstile",
      secretKey: keys.secretKey,
      allowedHostnames: [new URL(config.BETTER_AUTH_URL).hostname],
      expectedAction: TURNSTILE_ACTION,
      endpoints: verificationPaths,
    }),
  ] as const;
}
