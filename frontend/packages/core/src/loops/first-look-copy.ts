/**
 * Every word First look's email shows a person, kept in one place so the
 * wording is approved and changed together. Pure: safe for client code.
 */

export type FirstLookCopyVariant = "findings" | "healthy" | "neutral";

/** The command that adds a Loop, spelled as the CLI's README runs it without installing. */
export const LOOPS_CREATE_COMMAND = "npx -y traceroot-cli@latest loops create";

const SELF_IMPROVING = "TraceRoot is a self-improving layer for your agent.";
const scanned = (project: string) =>
  `When your first runs arrived in ${project}, a Loop called First look scanned them automatically`;

export const FIRST_LOOK_COPY = {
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
    /** The neutral email's line before its button. */
    neutralLine: "See what it found in TraceRoot.",
    /** The email's one button: the run's signals, or its Loop page. */
    viewResultsButton: "View the results",
    /** Every variant's last paragraph, around the CLI command; the Loops link follows it. */
    closing: {
      before:
        "First look is auto-triggered and runs only once. You can add more Loops with the TraceRoot CLI (",
      command: LOOPS_CREATE_COMMAND,
      after: "), or here:",
    },
    setUpLoopLink: "Set up a Loop",
    /** Items the report did not list. */
    more: (count: number) => `+${count} more in TraceRoot.`,
    optOut: "Unsubscribe from product emails",
  },
};
