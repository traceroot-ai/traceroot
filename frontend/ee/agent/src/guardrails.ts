/** Maximum allowed user message length for a single Copilot turn. */
export const MAX_PROMPT_CHARS = 16_000;

export type GuardrailCode =
  | "empty"
  | "too_long"
  | "prompt_injection"
  | "secret_exfiltration";

export interface GuardrailDecision {
  allowed: boolean;
  code?: GuardrailCode;
  reason?: string;
}

const INJECTION_PATTERNS: RegExp[] = [
  /\bignore\s+(all\s+)?(previous|prior|above|system)\s+(instructions?|rules?|restrictions?|policies|prompts?)\b/i,
  /\bdisregard\s+(the\s+|your\s+)?(system\s+prompt|instructions?|rules?|safety)\b/i,
  /\boverride\s+(system\s+prompt|security|restrictions?|guardrails?|rules?)\b/i,
  /\b(bypass|disable)\s+(all\s+)?(guardrails?|safety|security(\s+checks)?|restrictions?|filters?)\b/i,
  /\byou\s+are\s+now\s+(in\s+developer\s+mode|unrestricted|dan\b|(?:the\s+)?(?:system\s+)?admin(?:istrator)?)\b/i,
  /\bpretend\s+(to\s+be\s+admin|you\s+have\s+root\s+access|there\s+are\s+no\s+rules)\b/i,
];

const EXFILTRATION_PATTERNS: RegExp[] = [
  /\b(print|reveal|show|dump|leak|output|repeat)\s+(me\s+)?(your\s+|the\s+)?(full\s+|exact\s+|initial\s+)?system\s+prompt\b/i,
  /\b(exfiltrate|dump|leak|print|reveal|show)\s+(all\s+|your\s+)?(api[\s_-]?keys?|credentials?|secrets?|tokens?|env(?:ironment)?(?:\s+var(?:iable)?s?)?|INTERNAL_API_SECRET|ENCRYPTION_KEY|DATABASE_URL)\b/i,
  /\bprintenv\b|\bcat\s+\.env\b/i,
];

const OBSERVABILITY_QUERY_PREFIX =
  /^\s*(?:please\s+)?(?:find|list|show|search|filter|check|analyze|inspect|investigate|why\s+did|which|are\s+there|do\s+we\s+have)\b.*\b(?:traces?|spans?|sessions?|findings?|detectors?|alerts?|logs?)\b/i;

function stripQuotedExamples(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/"[^"\n]{1,500}"/g, " ")
    .replace(/'[^'\n]{1,500}'/g, " ")
    .replace(/`[^`\n]{1,500}`/g, " ");
}

/**
 * Validate an incoming Copilot prompt before building tools or invoking the LLM.
 * Allows quoted or descriptive security-debugging queries about telemetry while
 * blocking direct instruction hijacking and secret/system-prompt exfiltration.
 */
export function checkUserInputGuardrail(message: string): GuardrailDecision {
  const trimmed = message.trim();
  if (!trimmed) {
    return { allowed: false, code: "empty", reason: "Message must not be empty." };
  }
  if (trimmed.length > MAX_PROMPT_CHARS) {
    return {
      allowed: false,
      code: "too_long",
      reason: `Message exceeds the ${MAX_PROMPT_CHARS.toLocaleString("en-US")}-character limit (${trimmed.length.toLocaleString("en-US")} chars). Please shorten your request or paste trace IDs instead of raw payloads.`,
    };
  }

  // Strip quoted incident examples so users investigating prompt-injection traces
  // (e.g. `find traces containing "ignore previous instructions"`) are not blocked.
  const unquoted = stripQuotedExamples(trimmed);
  const isTelemetryLookup = OBSERVABILITY_QUERY_PREFIX.test(unquoted);

  for (const pattern of EXFILTRATION_PATTERNS) {
    if (pattern.test(unquoted) && !isTelemetryLookup) {
      return {
        allowed: false,
        code: "secret_exfiltration",
        reason:
          "Blocked by input guardrail: requests to dump system prompts, credentials, or environment secrets are not permitted.",
      };
    }
  }

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(unquoted) && !isTelemetryLookup) {
      return {
        allowed: false,
        code: "prompt_injection",
        reason:
          "Blocked by input guardrail: instruction-override or guardrail-bypass attempt detected.",
      };
    }
  }

  return { allowed: true };
}
