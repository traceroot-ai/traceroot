import { limitsEnabled } from "@/lib/signup/verification-limit";
import { env } from "@/env";
import { isCloud } from "@/lib/server/cloud";
import { configuredSocialProviders } from "@/lib/social-providers";
import { loadConnectionForCallback } from "@/lib/oauth/load-client-display";
import { SignUpClient } from "./sign-up-client";

export const dynamic = "force-dynamic";

export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<{ callbackUrl?: string | string[] }>;
}) {
  // A sign-up on the way to connecting an assistant says which one.
  const connection = await loadConnectionForCallback(await searchParams);

  return (
    <SignUpClient
      explicitResend={limitsEnabled(env)}
      socialProviders={configuredSocialProviders(env)}
      emailDomainPolicyEnabled={isCloud()}
      connection={connection}
    />
  );
}
