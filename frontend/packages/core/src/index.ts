// Database
export { prisma } from "./lib/prisma.ts";
export { PrismaClient, Prisma } from "@prisma/client";
export * from "./ee/billing/index.ts";

// Encryption
export { encryptKey, decryptKey, maskKey } from "./lib/encryption.ts";

// BYOK key resolution
export { resolveWorkspaceApiKey, invalidateWorkspaceApiKeyCache } from "./lib/workspace-api-key.ts";

// Transactional-email card template
export {
  EMAIL_COLORS,
  EMAIL_FONT_STACK,
  EMAIL_STOCK_LOGOS,
  emailLogo,
  emailLogoImg,
  EMAIL_PIXEL_WORDMARK_URL,
  escapeHtml,
  renderEmailCard,
} from "./lib/email-card.ts";
export type { EmailLogo } from "./lib/email-card.ts";
export {
  EMAIL_BUTTON,
  EMAIL_HEADER_HEAD,
  emailHeaderLines,
  emailHeaderWidth,
  fitEmailHeaderLine,
  renderEmailHeaderRow,
  renderEmailHeaderTable,
} from "./lib/email-header.ts";
export type { EmailHeader, EmailHeaderTone } from "./lib/email-header.ts";

// Re-export Prisma types
export type {
  User,
  Workspace,
  WorkspaceMember,
  Project,
  AccessKey,
  Invite,
  Account,
  GitHubInstallation,
  ModelProvider,
  TurnKind,
  TraceStatus,
  // Offline evaluation
  Dataset,
  DatasetVersion,
  TestCase,
  Evaluation,
  EvaluationRun,
  EvaluationResult,
  Score,
} from "@prisma/client";

// Environment switches shared by the services
export * from "./env-flag.ts";

// Constants & Zod schemas
export * from "./constants.ts";
export * from "./schemas.ts";
export * from "./eval-contract.ts";

// Alert domain (shared by the API routes, the alerts UI and the worker)
export * from "./alerts.ts";

// LLM Providers
export * from "./llm-providers.ts";

// The models a workspace can run a detector on, and the check a detector write makes against them
export * from "./workspace-models.ts";

// Model Pricing (DB-backed)
export * from "./model-pricing/index.ts";

// Shared types
export * from "./types/index.ts";

// NOTE: pi-ai Model resolver lives at `@traceroot/core/model-resolver` (subpath),
// the capture policy for persisted tool I/O (agent StreamPersister + SDK
// captureToolIo) at `@traceroot/core/capture-policy`, and the detector
// execution helpers at `@traceroot/core/rca-executions`. We do NOT re-export
// them here — pulling pi-ai or node:crypto/Buffer into the main barrel would
// bundle Node-only code into the Next.js client. Server-side consumers (agent,
// detector worker) import explicitly from the subpath. The reader-facing
// wording for output the policy withheld is dependency-free and lives at
// `@traceroot/core/capture-note` (shared by the agent's spans and the UI).
