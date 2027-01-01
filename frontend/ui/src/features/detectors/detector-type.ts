/**
 * The type rules every detector write applies, so the cookie route and the
 * write service (public API, agent) accept and refuse the same payloads with
 * the same messages.
 *
 * An "llm" detector is judged by the detection model with its prompt. A
 * "rule" detector checks spans against its ruleConfig with no model call, so
 * the model fields and an output schema do not apply to it, and a ruleConfig
 * does not apply to an LLM detector. The type is fixed at creation.
 */
import {
  isDetectorType,
  validateRuleConfig,
  type DetectorType,
  type RuleConfig,
} from "@traceroot/core/rule-detector";
import { getTemplate, templateType } from "./templates";

export type DetectorTypeResolution =
  | { ok: true; type: "llm"; ruleConfig: null }
  | { ok: true; type: "rule"; ruleConfig: RuleConfig }
  | { ok: false; error: string };

const TYPE_MESSAGE = 'type must be "llm" or "rule"';

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

/** Why a rule detector cannot carry these model-side fields, or null. */
function ruleOnlyProblem(fields: {
  detectionModel?: unknown;
  detectionProvider?: unknown;
  detectionSource?: unknown;
  outputSchema?: unknown;
}): string | null {
  for (const key of ["detectionModel", "detectionProvider", "detectionSource"] as const) {
    if (isSet(fields[key])) return `${key} does not apply to a rule detector`;
  }
  if (Array.isArray(fields.outputSchema) && fields.outputSchema.length > 0) {
    return "outputSchema does not apply to a rule detector";
  }
  return null;
}

/**
 * Resolve a new detector's type and rule. The type defaults to the template's
 * (a rule template such as "missing_data" creates a rule detector), and a
 * rule template's ruleConfig is adopted when none is sent.
 */
export function resolveDetectorType(input: {
  template: string;
  type?: unknown;
  ruleConfig?: unknown;
  outputSchema?: unknown;
  detectionModel?: unknown;
  detectionProvider?: unknown;
  detectionSource?: unknown;
}): DetectorTypeResolution {
  if (input.type !== undefined && !isDetectorType(input.type)) {
    return { ok: false, error: TYPE_MESSAGE };
  }
  const template = getTemplate(input.template);
  const fromTemplate = templateType(template);
  const type: DetectorType = (input.type as DetectorType | undefined) ?? fromTemplate;

  if (template && template.id !== "blank" && type !== fromTemplate) {
    return {
      ok: false,
      error: `template "${template.id}" creates ${fromTemplate === "rule" ? "a rule" : "an llm"} detector; use template "blank" for a custom ${type} detector`,
    };
  }

  if (type === "llm") {
    if (isSet(input.ruleConfig)) {
      return { ok: false, error: "ruleConfig applies only to a rule detector" };
    }
    return { ok: true, type, ruleConfig: null };
  }

  const ruleConfig = input.ruleConfig ?? template?.ruleConfig;
  if (ruleConfig === undefined || ruleConfig === null) {
    return { ok: false, error: "ruleConfig is required for a rule detector" };
  }
  const problem = validateRuleConfig(ruleConfig) ?? ruleOnlyProblem(input);
  if (problem) return { ok: false, error: problem };
  return { ok: true, type, ruleConfig: ruleConfig as RuleConfig };
}

/**
 * Why a patch does not fit the stored detector's type, or null. The type
 * itself cannot be patched.
 */
export function detectorPatchTypeProblem(
  storedType: string,
  patch: {
    ruleConfig?: unknown;
    outputSchema?: unknown;
    detectionModel?: unknown;
    detectionProvider?: unknown;
    detectionSource?: unknown;
  },
): string | null {
  if (storedType !== "rule") {
    // null reads as unset, as on create, so a read-then-PATCH round trip works.
    return isSet(patch.ruleConfig) ? "ruleConfig applies only to a rule detector" : null;
  }
  if (patch.ruleConfig !== undefined) {
    const problem = validateRuleConfig(patch.ruleConfig);
    if (problem) return problem;
  }
  return ruleOnlyProblem(patch);
}
