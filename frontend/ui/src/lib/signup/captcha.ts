export const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";
export const TURNSTILE_ACTION = "verify_email";

type Config = {
  TRACEROOT_CLOUD_ENV?: string;
  SIGNUP_GUARD_REDIS_URL?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
};

export function limitsEnabled(config: Config) {
  return Boolean(config.TRACEROOT_CLOUD_ENV && config.SIGNUP_GUARD_REDIS_URL?.trim());
}

// Used by the server pages, CSP and auth plugin. Pass only siteKey to the client.
export function turnstileKeys(env: Config) {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim();
  return limitsEnabled(env) && siteKey && secretKey ? { siteKey, secretKey } : null;
}
