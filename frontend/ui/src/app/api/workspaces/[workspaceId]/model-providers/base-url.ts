import { z } from "zod";

// Long enough for any real endpoint, and keeps the work done on a caller-supplied URL bounded:
// `abort` stops validation there, so a later `.url()` check never parses an over-length value.
export const baseUrlSchema = z.string().max(2048, {
  error: "Base URL must be at most 2048 characters",
  abort: true,
});
