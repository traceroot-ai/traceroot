import { z } from "zod";

/**
 * The public configuration the browser needs. It is read from the server's
 * environment on each request and handed to the browser by the root layout, so
 * the web image no longer bakes an environment into the build.
 *
 * Supply the existing `NEXT_PUBLIC_*` variables to the running web service.
 * Only values safe to expose to the browser belong here.
 */
const runtimeConfigSchema = z.object({
  appUrl: z.string().default("http://localhost:3000"),
  apiUrl: z.string().default("/api/v1"),
  posthogKey: z.string().optional(),
  posthogHost: z.string().optional(),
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

// Validate before sending deployment settings to the browser. A network-path
// reference such as //host or /\host must never count as a same-origin path.
function isPublicUrl(value: string, allowPath: boolean): boolean {
  if (/[\\?#\s]/.test(value)) return false;
  if (allowPath && value.startsWith("/")) return !value.startsWith("//");
  if (!/^https?:\/\/[^/]/i.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && (allowPath || url.pathname === "/");
}

export function readPageConfig(): RuntimeConfig {
  const config = readRuntimeConfig();
  if (!isPublicUrl(config.appUrl, false)) {
    throw new Error("NEXT_PUBLIC_APP_URL must be an HTTP(S) origin");
  }
  if (!isPublicUrl(config.apiUrl, true)) {
    throw new Error("NEXT_PUBLIC_API_URL must be an absolute path or HTTP(S) URL");
  }
  return config;
}
