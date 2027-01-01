import { BEDROCK_USE_DEFAULT_CREDENTIALS } from "@traceroot/core/llm-providers";
import { z } from "zod";

// Only the Bedrock useDefaultCredentials branch may create this internal value.
export const apiKeySchema = z
  .string()
  .trim()
  .refine((key) => key !== BEDROCK_USE_DEFAULT_CREDENTIALS, "Invalid API key");
