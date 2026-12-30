import { limitsEnabled, turnstileKeys } from "@/lib/signup/captcha";
import { env } from "@/env";
import { isSmtpConfigured } from "@/lib/email/send-password-reset-email";
import { configuredSocialProviders } from "@/lib/social-providers";
import { loadConnectionForCallback } from "@/lib/oauth/load-client-display";
import { SignInClient } from "./sign-in-client";

export const dynamic = "force-dynamic";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ callbackUrl?: string | string[] }>;
}) {
  // A sign-in on the way to connecting an assistant says which one.
  const connection = await loadConnectionForCallback(await searchParams);

  return (
    <SignInClient
      explicitResend={limitsEnabled(env)}
      turnstileSiteKey={turnstileKeys(env)?.siteKey}
      socialProviders={configuredSocialProviders(env)}
      passwordResetEnabled={isSmtpConfigured()}
      connection={connection}
    />
  );
}
