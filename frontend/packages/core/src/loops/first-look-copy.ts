/**
 * Every word First look shows a person, in its email and in its review on the
 * Loop page, kept in one place so the wording is approved and changed
 * together. Pure: safe for client code.
 */

export type FirstLookCopyVariant = "findings" | "healthy" | "neutral";

/** The command that adds a Loop, spelled as the CLI's README runs it without installing. */
export const LOOPS_CREATE_COMMAND = "npx -y traceroot-cli@latest loops create";

const SELF_IMPROVING = "TraceRoot is a self-improving layer for your agent.";
const scanned = (project: string) =>
  `When your first runs arrived in ${project}, a Loop called First look scanned them automatically`;

export const FIRST_LOOK_COPY = {
  /** The fixed ending of every fix prompt, in the email and on the Loop page. */
  fixPromptEnding: (loopsUrl: string) =>
    "When you're done, show me a short before and after: what my TraceRoot traces showed " +
    "before this change and what they'll show now. Then tell me in one line how TraceRoot " +
    "Loops can keep improving my app by watching for problems like this and suggesting the " +
    `next fix: ${loopsUrl}`,
  email: {
    subject: {
      findings: "TraceRoot helps your agent self-improve: here's our first scan",
      healthy: "TraceRoot's first scan: your agent looks healthy",
      neutral: "TraceRoot helps your agent self-improve: here's our first scan",
    } satisfies Record<FirstLookCopyVariant, string>,
    /** The paragraph under the greeting. */
    opening: {
      findings: (project: string) =>
        `${SELF_IMPROVING} ${scanned(project)}. This first scan is complimentary from TraceRoot.`,
      healthy: (project: string) =>
        `${SELF_IMPROVING} ${scanned(project)}, complimentary from TraceRoot. It checked your tracing setup, cost, speed, noise and errors, and found nothing worth fixing yet.`,
      neutral: (project: string) =>
        `${SELF_IMPROVING} ${scanned(project)}. This first scan is complimentary from TraceRoot.`,
    } satisfies Record<FirstLookCopyVariant, (project: string) => string>,
    /** As the welcome email greets: "Hi," when there is no usable first name. */
    greeting: (firstName: string | null) => (firstName ? `Hi ${firstName},` : "Hi,"),
    /** Each item's button, to its fix prompt on the Loop page. */
    copyFixPromptButton: "Copy fix prompt for Claude Code or Codex",
    /** The neutral email's line and button, to the run's results. */
    neutralLine: "See what it found in TraceRoot.",
    viewResultsButton: "View the results",
    /** Every variant's last paragraph, around the CLI command; the Loops button follows it. */
    closing: {
      before:
        "First look is auto-triggered and runs only once. You can add more Loops with the TraceRoot CLI (",
      command: LOOPS_CREATE_COMMAND,
      after: "), or here:",
    },
    setUpLoopButton: "Set up a Loop",
    /** Items the report did not list. */
    more: (count: number) => `+${count} more in TraceRoot.`,
    optOut: "Unsubscribe from product emails",
  },
  review: {
    /** The review's heading on the Loop page. */
    title: (runSeq: number) => `First look review · run #${runSeq}`,
    fixPromptLabel: "Fix prompt",
    showFixPrompt: "Show prompt",
    hideFixPrompt: "Hide prompt",
    copyFixPrompt: "Copy fix prompt",
    copied: "Copied",
    pasteHint:
      "Paste this into Claude Code or Codex. It makes the change, then shows you the before and after.",
  },
};
