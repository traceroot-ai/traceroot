"use client";

import { createAuthClient } from "better-auth/react";
import { adminClient, deviceAuthorizationClient } from "better-auth/client/plugins";
import { oauthProviderClient } from "@better-auth/oauth-provider/client";

// better-auth uses the page's own origin in the browser and the server's
// BETTER_AUTH_URL during SSR, so the app URL no longer has to be baked in.
export const authClient = createAuthClient({
  plugins: [adminClient(), deviceAuthorizationClient(), oauthProviderClient()],
});

export const { useSession, signIn, signOut, signUp } = authClient;
