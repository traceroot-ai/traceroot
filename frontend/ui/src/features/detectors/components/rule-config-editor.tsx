"use client";

import { RULE_FIELDS, RULE_OPS } from "@traceroot/core/rule-detector";
import { parseRuleConfigText } from "../utils";

interface RuleConfigEditorProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  /** "p-4" on the create page, "p-3" in the edit panel, matching the cards around it. */
  padding?: string;
}

/**
 * The Rule card a rule detector shows in place of Model and Prompt: the rule
 * as JSON, its first problem in the write path's words, and the fields and
 * ops a condition can use.
 */
export function RuleConfigEditor({ id, value, onChange, padding = "p-4" }: RuleConfigEditorProps) {
  const parsed = parseRuleConfigText(value);
  const error = parsed.ok ? null : parsed.error;
  return (
    <div className="border border-border">
      <div className="flex h-9 items-center justify-between border-b border-border px-4">
        <label htmlFor={id} className="text-[13px] font-medium text-foreground">
          Rule
        </label>
        <span className="text-[12px] text-muted-foreground">
          Deterministic, no model call to detect
        </span>
      </div>
      <div className={padding}>
        <textarea
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          rows={12}
          spellCheck={false}
          aria-invalid={error !== null}
          aria-describedby={`${id}-help`}
          className="resize-vertical w-full border border-input bg-background px-3 py-2 font-mono text-[12px] leading-relaxed focus:outline-none focus:ring-1 focus:ring-ring"
        />
        {error && (
          <p role="alert" className="mt-1.5 text-[12px] text-destructive">
            {error}
          </p>
        )}
        <div id={`${id}-help`} className="mt-2 space-y-1 text-[12px] text-muted-foreground">
          <p>
            The trace is flagged when a span matches: one condition with{" "}
            <code className="font-mono">&quot;match&quot;: &quot;any&quot;</code>, every condition
            with <code className="font-mono">&quot;all&quot;</code>.{" "}
            <code className="font-mono">spanKinds</code> limits the check to spans of those kinds.
          </p>
          <p>
            Fields: <span className="font-mono">{RULE_FIELDS.join(", ")}</span>. Below input, output
            and metadata, a dot path reads the JSON (
            <span className="font-mono">metadata.user.id</span>).
          </p>
          <p>
            Ops: <span className="font-mono">{RULE_OPS.join(", ")}</span>.
          </p>
        </div>
      </div>
    </div>
  );
}
