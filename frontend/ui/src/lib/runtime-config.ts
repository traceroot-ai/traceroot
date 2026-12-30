import { z } from "zod";

/**
 * The public configuration the browser needs. It is read from the server's
 * environment on each request and handed to the browser by the root layout, so
 * the web image no longer bakes an environment into the build.
 *
 * The variables keep their historical `NEXT_PUBLIC_*` names so existing
 * deployments need no change. Nothing here is a secret.
 */
const runtimeConfigSchema = z.object({
  appUrl: z.string().default("http://localhost:3000"),
  apiUrl: z.string().default("/api/v1"),
  posthogKey: z.string().optional(),
  posthogHost: z.string().default("https://us.i.posthog.com"),
  docsUrl: z.string().default("https://traceroot.ai/docs"),
  githubRepoUrl: z.string().default("https://github.com/traceroot-ai/traceroot"),
  githubIssuesUrl: z.string().default("https://github.com/traceroot-ai/traceroot/issues"),
  discordInviteUrl: z.string().default("https://discord.gg/TM2m3CtKuC"),
  foundersCalUrl: z.string().default("https://cal.com/traceroot/30min"),
});

export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

/**
 * Reads an environment variable at runtime.
 *
 * Next.js replaces static `process.env.NEXT_PUBLIC_*` reads with the value it
 * had at build time, which is what forced one web image per environment. A
 * computed key is not replaced, so this lookup sees the container's value.
 */
export function readRuntimeEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === "" ? undefined : value;
}

export function readRuntimeConfig(): RuntimeConfig {
  return runtimeConfigSchema.parse({
    appUrl: readRuntimeEnv("NEXT_PUBLIC_APP_URL"),
    apiUrl: readRuntimeEnv("NEXT_PUBLIC_API_URL"),
    posthogKey: readRuntimeEnv("NEXT_PUBLIC_POSTHOG_KEY"),
    posthogHost: readRuntimeEnv("NEXT_PUBLIC_POSTHOG_HOST"),
    docsUrl: readRuntimeEnv("NEXT_PUBLIC_DOCS_URL"),
    githubRepoUrl: readRuntimeEnv("NEXT_PUBLIC_GITHUB_REPO_URL"),
    githubIssuesUrl: readRuntimeEnv("NEXT_PUBLIC_GITHUB_ISSUES_URL"),
    discordInviteUrl: readRuntimeEnv("NEXT_PUBLIC_DISCORD_INVITE_URL"),
    foundersCalUrl: readRuntimeEnv("NEXT_PUBLIC_FOUNDERS_CAL_URL"),
  });
}

/**
 * The configuration for the current request (server) or page (browser). The
 * root layout carries the browser's copy on `<body data-runtime-config>`.
 */
export function runtimeConfig(): RuntimeConfig {
  if (typeof window === "undefined") return readRuntimeConfig();
  const serialized = document.body?.dataset.runtimeConfig;
  return serialized ? runtimeConfigSchema.parse(JSON.parse(serialized)) : readRuntimeConfig();
}
