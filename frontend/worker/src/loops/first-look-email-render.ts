/**
 * The First look email: one message, sent once per project, that carries the
 * First look run's own report (its summary). The report is read with
 * parseReport (@traceroot/core/loops), and every piece of it is cleaned like
 * finding text and HTML-escaped; no link is ever made from it.
 *
 * It is a product email in the product's email card, built from the card's
 * own parts (header row, colours, button, wordmark, the product footer slot):
 * the header, "Hi <name>,", plain paragraphs, the opt-out line. It is signed by
 * no one: First look is a Loop, not a person.
 *
 * Each item shows its title and its text. The report's fix prompts are left
 * out, in both parts: how to deliver them is still open. The email has one
 * button, "View the results", to the run's Loop's signals on the Signals page
 * (or its Loop page when there are none to show).
 *
 * Every link is built from NEXT_PUBLIC_APP_URL, the deployment's public app
 * address.
 */
import { type LoopRunStatus } from "@traceroot/core/loops";

/** The deployment's public app address, read when an email is built. */
export const appBaseUrl = () => process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

/** The report is asked to stay under 3,000 characters; bound what an email shows. */
const SUMMARY_CAP = 6_000;

/** Which email the run gets: its items, an all-clear, or a plain "here is the scan". */
export type FirstLookEmailVariant = "findings" | "healthy" | "neutral";

export interface FirstLookEmailInput {
  projectId: string;
  projectName: string;
  loopId: string;
  /** The Loop's name, as the Signals page's Loop filter takes it. */
  loopName: string;
  runId: string;
  /** The run's end state: "succeeded" (it recorded findings) or "quiet". */
  status: LoopRunStatus;
  /** How the agent ended: "submitted" when it finished its review. */
  agentStatus: string | null;
  summary: string | null;
  /** Every problem the run recorded (its finding keys), including those the report does not list. */
  findingCount: number;
  /** Whether this deployment turns findings into signals (signalsAvailable). */
  signalsAvailable: boolean;
}

/** The one reader this copy of the email goes to. */
export interface FirstLookReader {
  /** For "Hi <name>,"; null greets with "Hi,". */
  firstName: string | null;
  /** The product-email unsubscribe link for this reader's address. */
  unsubscribeUrl: string;
}

export function firstLookEmailVariant(
  input: Pick<FirstLookEmailInput, "status" | "agentStatus" | "findingCount">,
  /** Numbered items the report lists. */
  listedItems: number,
): FirstLookEmailVariant {
  if (input.findingCount > 0) return "findings";
  // Only a review that ran to its end, recorded nothing and lists nothing to
  // fix may call the setup healthy; anything else gets neutral wording.
  return input.status === "quiet" && input.agentStatus === "submitted" && listedItems === 0
    ? "healthy"
    : "neutral";
}

const projectUrl = (projectId: string) =>
  `${appBaseUrl()}/projects/${encodeURIComponent(projectId)}`;

/** The project's Loops page, where a Loop can keep watching for the same problems. */
export function firstLookLoopsUrl(input: Pick<FirstLookEmailInput, "projectId">): string {
  return `${projectUrl(input.projectId)}/loops`;
}

/** The run's Loop page: its runs and their summaries. */
export function firstLookLoopUrl(input: Pick<FirstLookEmailInput, "projectId" | "loopId">): string {
  return `${firstLookLoopsUrl(input)}/${encodeURIComponent(input.loopId)}`;
}

/**
 * Where "View the results" leads: the Signals page filtered to the run's Loop,
 * the same link the app's Loops table makes (loopSignalsHref in the UI). The
 * Loop page when the run recorded nothing, or when this deployment turns no
 * finding into a signal (signals need their model key).
 */
export function firstLookResultsUrl(
  input: Pick<
    FirstLookEmailInput,
    "projectId" | "loopId" | "loopName" | "findingCount" | "signalsAvailable"
  >,
): string {
  if (input.findingCount === 0 || !input.signalsAvailable) return firstLookLoopUrl(input);
  const params = new URLSearchParams({
    filters: JSON.stringify([{ field: "loop", op: "in", value: [input.loopName] }]),
  });
  return `${projectUrl(input.projectId)}/signals?${params}`;
}
