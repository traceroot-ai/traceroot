/**
 * The cloud welcome email: two versions, both signed by the
 * founder (../founder-email.ts). The self-hosted install keeps the original
 * welcome email (./copy.ts), unchanged.
 */
import type { FounderEmailCopy } from "../founder-email";

/** "exploring" is the look-around version, for someone just looking around for now. */
export type WelcomeVariant = "generic" | "exploring";

export interface FounderWelcomeInput {
  variant: WelcomeVariant;
  appUrl: string;
  /** The demo project, or the app when there is none. */
  demoUrl: string;
  bookingUrl: string;
  githubUrl: string;
  integrations?: { url: string; needsSlack: boolean; needsGitHub: boolean };
  /** Only while the follow-up emails are being sent. */
  followUpLine: boolean;
  /** Only for someone who will get the Slack invite, while invites are on. */
  slackInviteLine: boolean;
}

function integrationLine(settings: FounderWelcomeInput["integrations"]): string[] {
  if (!settings) return [];
  const { url, needsSlack, needsGitHub } = settings;
  if (needsSlack && needsGitHub) {
    return [
      `In [workspace settings](${url}), you can choose a Slack channel for alerts and connect your agent’s GitHub repo.`,
    ];
  }
  if (needsSlack) return [`You can [choose a Slack channel](${url}) for alerts.`];
  if (needsGitHub)
    return [
      `You can [connect your agent’s GitHub repo](${url}) so traceroot can check the code behind a trace.`,
    ];
  return [];
}

export function founderWelcomeCopy(input: FounderWelcomeInput): FounderEmailCopy {
  const integrations = integrationLine(input.integrations);
  const closing = [
    `If you’d like a hand with setup, [pick a time on my calendar](${input.bookingUrl}).`,
    ...(input.followUpLine
      ? [
          "Over the next few weeks we will send a few short emails on what to do after your first trace.",
        ]
      : []),
    ...(input.slackInviteLine
      ? [
          "You’ll also get a separate email from Slack inviting you to a private channel with our team.",
        ]
      : []),
    `[Star traceroot on GitHub](${input.githubUrl})`,
  ];

  if (input.variant === "exploring") {
    return {
      subject: "A trace you can explore",
      paragraphs: [
        "Welcome to traceroot. I’d start with the demo project. Pick a trace and open a tool call to see what the agent sent and what came back.",
      ],
      button: { label: "Open the demo project", url: input.demoUrl },
      after: [
        `When you’re ready to trace your own agent, [open traceroot](${input.appUrl}), choose your project, and copy its setup command.`,
        ...integrations,
        ...closing,
      ],
    };
  }
  return {
    subject: "Send your first trace",
    paragraphs: [
      `Welcome to traceroot. [Open traceroot](${input.appUrl}), choose your project, and copy its setup command. Run the command in your project directory, then run your agent as usual.`,
      "Open the trace from that run. You’ll see which tools your agent called and how long each step took.",
      ...integrations,
      "If you get stuck, reply and tell us which framework you’re using.",
      ...closing,
    ],
  };
}
