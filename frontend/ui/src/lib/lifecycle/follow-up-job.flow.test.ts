// The job against an in-memory stand-in for the tables it reads; sending is
// stood in for at sendOnce, so nothing leaves the test.
import { beforeEach, describe, expect, it, vi } from "vitest";

const DAY = 86_400_000;
const NOW = new Date("2026-12-10T12:00:00Z");
const START = "2026-12-01T00:00:00Z";
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

const db = vi.hoisted(() => ({
  runs: [] as { projectId: string; trigger: string; status: string }[],
  sessions: [] as { projectId: string; kind: string; metered: boolean }[],
  users: [] as { id: string; email: string; name: string | null; createdAt: Date }[],
  onboarding: [] as {
    userId: string;
    followUpsPausedAt: Date | null;
    unsubscribedAt: Date | null;
  }[],
  sends: [] as { userId: string; campaign: string; sentAt: Date | null; claimedAt: Date }[],
  members: [] as { userId: string; workspaceId: string }[],
  workspaces: [] as { id: string; createdBy: string | null; createTime: Date }[],
  projects: [] as {
    id: string;
    workspaceId: string;
    firstTraceReceiveTime: Date | null;
    hasDeletedLoopRuns?: boolean;
    createTime: Date;
    deleteTime?: Date | null;
    loops?: { status: string; id: string }[];
  }[],
  signals: [] as { projectId: string; status: string; mergedIntoId: string | null }[],
  github: [] as { workspaceId: string }[],
  slack: [] as { workspaceId: string }[],
  evalRuns: [] as { projectId: string }[],
}));
const inList = (v: string, where?: { in?: string[] }) => !where?.in || where.in.includes(v);
vi.mock("@traceroot/core", async (importOriginal) => ({
  // The email layout constants are the real ones; only the database is stood in.
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: {
    aISession: {
      findFirst: async ({
        where,
      }: {
        where: {
          projectId: { in: string[] };
          messages: { some: { kind: string } };
        };
      }) =>
        db.sessions.find(
          (s) => inList(s.projectId, where.projectId) && s.kind === where.messages.some.kind,
        ) ?? null,
    },
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        db.users.find((u) => u.id === where.id) ?? null,
      findMany: async ({ where }: { where: { createdAt: { gte: Date; lte: Date } } }) =>
        db.users
          .filter((u) => u.createdAt >= where.createdAt.gte && u.createdAt <= where.createdAt.lte)
          .sort((a, b) => +a.createdAt - +b.createdAt),
    },
    userOnboarding: {
      findUnique: async ({ where }: { where: { userId: string } }) =>
        db.onboarding.find((r) => r.userId === where.userId) ?? null,
    },
    emailSend: {
      create: mail.claim,
      deleteMany: mail.release,
      findMany: async ({ where }: { where: { userId: string } }) =>
        db.sends.filter((s) => s.userId === where.userId),
    },
    workspaceMember: {
      findMany: async ({ where }: { where: { userId: string } }) =>
        db.members
          .filter((m) => m.userId === where.userId)
          .map((m) => ({ workspace: db.workspaces.find((w) => w.id === m.workspaceId)! })),
    },
    project: {
      // Either by workspace ids (the facts), or by membership (the projects a
      // person can open): honours deleteTime and a workspace left out by id.
      findMany: async ({
        where,
      }: {
        where: {
          workspaceId?: { in: string[] };
          deleteTime?: null;
          workspace?: {
            members: { some: { userId: string; workspaceId?: { not: string } } };
            id?: { not: string };
          };
        };
      }) =>
        db.projects
          .filter((p) => inList(p.workspaceId, where.workspaceId))
          .filter((p) => !("deleteTime" in where) || !p.deleteTime)
          .filter(
            (p) =>
              !where.workspace ||
              (db.members.some(
                (m) =>
                  m.userId === where.workspace!.members.some.userId &&
                  m.workspaceId === p.workspaceId,
              ) &&
                p.workspaceId !== where.workspace.members.some.workspaceId?.not &&
                p.workspaceId !== where.workspace.id?.not),
          )
          .map((p) => ({
            ...p,
            loops: p.loops ?? [],
            workspace: { members: [{ role: "MEMBER" }], billingPlan: "pro" },
          }))
          .sort((a, b) => +a.createTime - +b.createTime || a.id.localeCompare(b.id)),
      findFirst: async ({
        where,
      }: {
        where: {
          id?: { in: string[] };
          workspaceId?: string;
          workspace?: { members: { some: { userId: string } } };
        };
      }) => {
        if (where.id) {
          return (
            db.projects.find(
              (p) =>
                inList(p.id, where.id) &&
                (p.hasDeletedLoopRuns || db.runs.some((run) => run.projectId === p.id)),
            ) ?? null
          );
        }
        const userId = where.workspace?.members.some.userId;
        const allowed = userId
          ? db.members
              .filter((m) => m.userId === userId && m.workspaceId !== "ws_demo")
              .map((m) => m.workspaceId)
          : [where.workspaceId!];
        return (
          [...db.projects]
            .sort((a, b) => +a.createTime - +b.createTime)
            .find((p) => allowed.includes(p.workspaceId)) ?? null
        );
      },
    },
    signal: {
      groupBy: async ({
        where,
      }: {
        where: { projectId: { in: string[] }; status: string; mergedIntoId: null };
      }) => {
        const counts = new Map<string, number>();
        for (const sig of db.signals) {
          if (!where.projectId.in.includes(sig.projectId)) continue;
          if (sig.status !== where.status || sig.mergedIntoId !== where.mergedIntoId) continue;
          counts.set(sig.projectId, (counts.get(sig.projectId) ?? 0) + 1);
        }
        return [...counts].map(([projectId, n]) => ({ projectId, _count: { _all: n } }));
      },
    },
    workspace: {
      findFirst: async ({ where }: { where: { createdBy: string } }) =>
        db.workspaces.find((w) => w.createdBy === where.createdBy && w.id !== "ws_demo") ?? null,
    },
    gitHubInstallation: {
      count: async ({ where }: { where: { workspaceId: { in: string[] } } }) =>
        db.github.filter((g) => inList(g.workspaceId, where.workspaceId)).length,
    },
    slackIntegration: {
      count: async ({ where }: { where: { workspaceId: { in: string[] } } }) =>
        db.slack.filter((s) => inList(s.workspaceId, where.workspaceId)).length,
    },
    evaluationRun: {
      count: async ({ where }: { where: { projectId: { in: string[] } } }) =>
        db.evalRuns.filter((r) => inList(r.projectId, where.projectId)).length,
    },
  },
}));

const mail = vi.hoisted(() => ({
  sendOnce: vi.fn(),
  claim: vi.fn(),
  release: vi.fn(),
  configured: true,
}));
vi.mock("@traceroot/core/email", () => ({
  hasHardBounce: async () => false,
  isBounceCheckConfigured: () => true,
  isProductMailConfigured: () => mail.configured,
  PRODUCT_FOOTER_SLOT: "<!--traceroot:postal-address-->",
  resendConfig: () => ({ replyTo: "team@example.test" }),
  sendOnce: mail.sendOnce,
  signUnsubscribeToken: () => "tok",
  unsubscribeHeaders: () => ({ "List-Unsubscribe": "<x>" }),
  UNSUBSCRIBE_PATH: "/api/email/unsubscribe",
}));
vi.mock("@/lib/server/cloud", () => ({ isCloud: () => true }));
vi.mock("@/env", () => ({ env: { NEXT_PUBLIC_APP_URL: "https://app.example" } }));
vi.mock("@/env.client", () => ({
  clientEnv: { NEXT_PUBLIC_FOUNDERS_CAL_URL: "https://cal.example/30min" },
}));
vi.mock("@/lib/demo-workspace", () => ({
  demoWorkspaceId: () => "ws_demo",
  userMembershipWhere: (userId: string, mode: string) => ({
    userId,
    ...(mode === "exclude-demo" && { workspaceId: { not: "ws_demo" } }),
  }),
}));

import { followUpFacts, openSignalsFor, OPEN_SIGNALS_SOURCE, runFollowUps } from "./follow-up-job";

function person(
  id: string,
  signedUpDaysAgo: number,
  opts: { trace?: number; invited?: boolean } = {},
) {
  const createdAt = ago(signedUpDaysAgo);
  db.users.push({ id, email: `${id}@acme.test`, name: `Kai ${id}`, createdAt });
  const ws = `ws_${id}`;
  db.workspaces.push({
    id: ws,
    createdBy: opts.invited ? "someone_else" : id,
    createTime: createdAt,
  });
  db.members.push({ userId: id, workspaceId: ws }, { userId: id, workspaceId: "ws_demo" });
  db.projects.push({
    id: `p_${id}`,
    workspaceId: ws,
    firstTraceReceiveTime: opts.trace !== undefined ? ago(opts.trace) : null,
    createTime: createdAt,
  });
  db.sends.push({ userId: id, campaign: "welcome", sentAt: createdAt, claimedAt: createdAt });
}

beforeEach(() => {
  for (const table of Object.values(db)) table.length = 0;
  db.workspaces.push({ id: "ws_demo", createdBy: null, createTime: ago(100) });
  db.projects.push({
    id: "p_demo",
    workspaceId: "ws_demo",
    firstTraceReceiveTime: ago(100),
    createTime: ago(100),
  });
  mail.configured = true;
  mail.sendOnce.mockReset().mockResolvedValue({ status: "sent", id: "m1" });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("the facts the decision reads", () => {
  it("come from the person's own workspaces, never the demo", async () => {
    person("u1", 9, { trace: 2 });
    db.projects.push({
      id: "p_u1_b",
      workspaceId: "ws_u1",
      firstTraceReceiveTime: ago(5),
      createTime: ago(8),
    });
    db.github.push({ workspaceId: "ws_u1" });
    db.slack.push({ workspaceId: "ws_demo" });
    db.evalRuns.push({ projectId: "p_demo" });
    db.onboarding.push({ userId: "u1", followUpsPausedAt: ago(1), unsubscribedAt: null });
    db.sends.push({ userId: "u1", campaign: "setup_help", sentAt: null, claimedAt: ago(0.5) });

    const facts = await followUpFacts("u1", NOW, new Date(START));
    expect(facts).toMatchObject({
      isCloud: true,
      signedUpAt: ago(9),
      firstTraceAt: ago(5),
      githubConnected: true,
      slackConnected: false,
      hasRunEval: false,
      paused: true,
      unsubscribed: false,
      invitedOnly: false,
    });
    // An email claimed and not yet sent counts from its claim.
    expect(facts?.sends).toContainEqual({ campaign: "setup_help", at: ago(0.5) });
  });

  it("count the welcome only once it was sent, and an unsent follow-up from its claim", async () => {
    person("u2", 3);
    // The welcome's claim, with no send recorded.
    db.sends.find((s) => s.userId === "u2" && s.campaign === "welcome")!.sentAt = null;
    db.sends.push({ userId: "u2", campaign: "last_note", sentAt: null, claimedAt: ago(0.5) });
    const facts = await followUpFacts("u2", NOW, new Date(START));
    expect(facts?.sends).toEqual([{ campaign: "last_note", at: ago(0.5) }]);
  });

  it("say invited-only for someone only in a colleague's workspace", async () => {
    person("u2", 3, { invited: true });
    expect((await followUpFacts("u2", NOW, new Date(START)))?.invitedOnly).toBe(true);
  });

  it("are null for an unknown user", async () => {
    expect(await followUpFacts("nobody", NOW, new Date(START))).toBeNull();
  });
});

describe("a run that sends", () => {
  const environment = { LIFECYCLE_EMAILS_ENABLED: "true", LIFECYCLE_START_AT: START };

  it("sends each due email once through sendOnce, with this person's links", async () => {
    person("due", 3);
    person("early", 1);
    person("traced", 9, { trace: 8 });
    const run = await runFollowUps({ environment, now: NOW });

    expect(run).toMatchObject({
      mode: "send",
      considered: 3,
      due: { setup_help: 1, connect_slack_github: 1 },
      sent: 2,
    });
    expect(run.notDue).toEqual({ nothing_due: 1 });
    const keys = mail.sendOnce.mock.calls.map(([, key]) => key);
    expect(keys).toEqual([
      { userId: "traced", campaign: "connect_slack_github", kind: "product" },
      { userId: "due", campaign: "setup_help", kind: "product" },
    ]);

    const build = mail.sendOnce.mock.calls[1][2] as () => {
      to: string;
      text: string;
      idempotencyKey: string;
      tags: Record<string, string>;
    };
    const email = build();
    expect(email.to).toBe("due@acme.test");
    expect(email.idempotencyKey).toBe("setup_help/due");
    expect(email.tags).toEqual({ category: "product", template: "setup_help" });
    expect(email.text).toContain("Open setup: https://app.example/projects/p_due/traces");
    expect(email.text).toContain("Pick a time (https://cal.example/30min)");

    const connect = (mail.sendOnce.mock.calls[0][2] as () => { text: string })();
    expect(connect.text).toContain(
      "https://app.example/workspaces/ws_traced/settings/integrations",
    );
  });

  it("sends Setup help on day 3 only to someone whose welcome was sent", async () => {
    person("sent", 3);
    person("claimed", 3);
    db.sends.find((s) => s.userId === "claimed" && s.campaign === "welcome")!.sentAt = null;
    mail.sendOnce.mockResolvedValue({ status: "sent", id: "e1" });
    const run = await runFollowUps({ now: NOW, environment });
    expect(run.due).toEqual({ setup_help: 1 });
    expect(run.notDue).toMatchObject({ no_welcome: 1 });
    expect(mail.sendOnce).toHaveBeenCalledTimes(1);
    expect(mail.sendOnce.mock.calls[0][1]).toMatchObject({
      userId: "sent",
      campaign: "setup_help",
    });
  });

  it("counts sends that failed or were already claimed elsewhere", async () => {
    person("a", 3);
    person("b", 3);
    mail.sendOnce
      .mockResolvedValueOnce({ status: "failed", error: "x" })
      .mockResolvedValueOnce({ status: "in-flight" });
    const run = await runFollowUps({ environment, now: NOW });
    expect(run).toMatchObject({ sent: 0, failed: 1, skipped: 1 });
  });

  it("links the demo project for Last note", async () => {
    person("late", 7);
    db.sends.push({ userId: "late", campaign: "setup_help", sentAt: ago(4), claimedAt: ago(4) });
    await runFollowUps({ environment, now: NOW });
    const email = (mail.sendOnce.mock.calls[0][2] as () => { text: string })();
    expect(email.text).toContain(
      "Open the demo project: https://app.example/projects/p_demo/traces",
    );
  });

  it("does not send while product mail is not configured", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mail.configured = false;
    person("due", 3);
    expect((await runFollowUps({ environment, now: NOW })).considered).toBe(0);
    expect(mail.sendOnce).not.toHaveBeenCalled();
  });
});

describe("a dry run", () => {
  it("counts what is due, logs the user id and email name only, and sends nothing", async () => {
    person("due", 3);
    const run = await runFollowUps({
      environment: { LIFECYCLE_EMAILS_DRY_RUN: "true", LIFECYCLE_START_AT: START },
      now: NOW,
    });
    expect(run).toMatchObject({ mode: "dry_run", due: { setup_help: 1 }, sent: 0 });
    expect(mail.sendOnce).not.toHaveBeenCalled();
    const logged = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logged).toContain("user due is due setup_help");
    expect(logged).not.toContain("@acme.test");
  });
});

describe("the open-signals line in Slack and GitHub", () => {
  const environment = { LIFECYCLE_EMAILS_ENABLED: "true", LIFECYCLE_START_AT: START };
  // Signed up 9 days ago, first trace 8 days ago: Slack and GitHub is due.
  const due = () => person("u1", 9, { trace: 8 });
  const open = (
    projectId: string,
    n: number,
    status = "open",
    mergedIntoId: string | null = null,
  ) => {
    for (let i = 0; i < n; i += 1) db.signals.push({ projectId, status, mergedIntoId });
  };
  const sent = async () => {
    const run = await runFollowUps({ environment, now: NOW });
    expect(run.due).toEqual({ connect_slack_github: 1 });
    const build = mail.sendOnce.mock.calls[0][2] as () => {
      text: string;
      html: string;
      tags: Record<string, string>;
    };
    return build();
  };
  const signalsUrl = (projectId: string) =>
    `https://app.example/projects/${projectId}/signals?from=${OPEN_SIGNALS_SOURCE}`;

  it("leaves the line and the variant tag out when no project has an open signal", async () => {
    due();
    const email = await sent();
    expect(email.text).not.toContain("open signal");
    expect(email.html).not.toContain("/signals");
    expect(email.tags).toEqual({ category: "product", template: "connect_slack_github" });
    expect(email.text).toContain(
      "Open integrations: https://app.example/workspaces/ws_u1/settings/integrations",
    );
  });

  it("says one open signal, links that project's signals in HTML and text, and tags the email", async () => {
    due();
    open("p_u1", 1);
    const email = await sent();
    expect(email.text).toContain(
      `1 open signal (${signalsUrl("p_u1")}) is waiting in your project.`,
    );
    expect(email.html).toContain(`<a href="${signalsUrl("p_u1")}"`);
    expect(email.html).toContain(">1 open signal</a> is waiting in your project.");
    expect(email.tags).toEqual({
      category: "product",
      template: "connect_slack_github",
      variant: "open_signals",
    });
    // The integrations button is unchanged and carries no marker.
    expect(email.text).toContain(
      "Open integrations: https://app.example/workspaces/ws_u1/settings/integrations",
    );
    expect(email.html).not.toContain("settings/integrations?from=");
  });

  it("counts only open signals not merged into another, in the plural", async () => {
    due();
    open("p_u1", 3);
    open("p_u1", 2, "resolved");
    open("p_u1", 1, "dismissed");
    open("p_u1", 4, "open", "sig_target");
    const email = await sent();
    expect(email.text).toContain(
      `3 open signals (${signalsUrl("p_u1")}) are waiting in your project.`,
    );
  });

  it("ignores projects the person cannot open: someone else's, the demo, a deleted one", async () => {
    due();
    db.workspaces.push({ id: "ws_other", createdBy: "other", createTime: ago(20) });
    db.projects.push({
      id: "p_other",
      workspaceId: "ws_other",
      firstTraceReceiveTime: null,
      createTime: ago(20),
    });
    db.projects.push({
      id: "p_gone",
      workspaceId: "ws_u1",
      firstTraceReceiveTime: null,
      createTime: ago(9),
      deleteTime: ago(1),
    });
    open("p_other", 9);
    open("p_demo", 9);
    open("p_gone", 9);
    expect(await openSignalsFor("u1")).toBeNull();
    const email = await sent();
    expect(email.text).not.toContain("open signal");
    expect(email.tags.variant).toBeUndefined();
  });

  it("picks the project with the most, then the oldest, the same way every time", async () => {
    due();
    db.projects.push({
      id: "p_u1_b",
      workspaceId: "ws_u1",
      firstTraceReceiveTime: null,
      createTime: ago(5),
    });
    db.projects.push({
      id: "p_u1_c",
      workspaceId: "ws_u1",
      firstTraceReceiveTime: null,
      createTime: ago(9),
    });
    open("p_u1_b", 2);
    open("p_u1_c", 2);
    open("p_u1", 1);
    // p_u1_b and p_u1_c tie at 2: the older project, p_u1_c, wins.
    expect(await openSignalsFor("u1")).toEqual({ projectId: "p_u1_c", count: 2 });
    open("p_u1_b", 1);
    expect(await openSignalsFor("u1")).toEqual({ projectId: "p_u1_b", count: 3 });
  });

  it("is never looked up, or added, for the other emails", async () => {
    person("u1", 3);
    open("p_u1", 5);
    const run = await runFollowUps({ environment, now: NOW });
    expect(run.due).toEqual({ setup_help: 1 });
    const email = (
      mail.sendOnce.mock.calls[0][2] as () => { text: string; tags: Record<string, string> }
    )();
    expect(email.text).not.toContain("open signal");
    expect(email.tags.variant).toBeUndefined();
  });
});

vi.mock("@/lib/loops-enabled", () => ({ isLoopsEnabled: vi.fn(() => true) }));
import { isLoopsEnabled } from "@/lib/loops-enabled";
vi.mock("@traceroot/core/loops", async (original) => ({
  ...(await original<typeof import("@traceroot/core/loops")>()),
  countProjectLoopRunsSince: async () => 0,
}));

const loopEnvironment = {
  LIFECYCLE_EMAILS_ENABLED: "true",
  LIFECYCLE_START_AT: START,
  FIRST_LOOP_START_AT: START,
};

it("rechecks destination, consent and competing sends inside the claim", async () => {
  person("loop", 6, { trace: 3 });
  const environment = loopEnvironment;
  const url = "https://app.example/projects/p_loop/loops/new?from=next-steps";

  vi.mocked(isLoopsEnabled).mockReturnValueOnce(false);
  await runFollowUps({ now: NOW, environment });
  await runFollowUps({ now: NOW, environment: { ...environment, FIRST_LOOP_START_AT: "invalid" } });
  expect(mail.sendOnce).not.toHaveBeenCalled();
  expect(
    (
      await runFollowUps({
        now: NOW,
        environment: { ...environment, LIFECYCLE_EMAILS_DRY_RUN: "true" },
      })
    ).due,
  ).toEqual({ first_loop: 1 });
  expect(mail.sendOnce).not.toHaveBeenCalled();
  await runFollowUps({ now: NOW, environment });
  const [, key, build] = mail.sendOnce.mock.calls[0];
  expect(key).toMatchObject({ campaign: "first_loop", userId: "loop" });
  db.sends.push({ userId: "loop", campaign: "first_loop", sentAt: null, claimedAt: NOW });
  expect(await build()).toMatchObject({
    idempotencyKey: "first_loop/loop",
    header: { line1: "YOUR FIRST LOOP", line2: "CHECK YOUR TRACES" },
    text: expect.stringContaining(url),
  });
  const project = db.projects.find((p) => p.id === "p_loop")!;
  project.id = "other";
  expect(await build()).toBeNull();
  project.id = "p_loop";
  project.deleteTime = NOW;
  expect(await build()).toBeNull();
  project.deleteTime = null;
  db.onboarding.push({ userId: "loop", followUpsPausedAt: null, unsubscribedAt: NOW });
  expect(await build()).toBeNull();
  db.onboarding[0] = { userId: "loop", followUpsPausedAt: NOW, unsubscribedAt: null };
  expect(await build()).toBeNull();
  db.onboarding.length = 0;
  db.sends.push({ userId: "loop", campaign: "last_note", sentAt: null, claimedAt: NOW });
  expect(await build()).toBeNull();
});

it.each(["quiet", "succeeded"])(
  "excludes a %s automatic First look at selection and just before delivery",
  async (status) => {
    person("loop", 6, { trace: 3 });
    const run = { projectId: "p_loop", trigger: "first_look", status };
    const options = { now: NOW, environment: loopEnvironment };
    db.runs.push(run);
    await runFollowUps(options);
    expect(mail.sendOnce).not.toHaveBeenCalled();

    db.runs.pop();
    await runFollowUps(options);
    expect(mail.sendOnce).toHaveBeenCalledTimes(1);
    const build = mail.sendOnce.mock.calls[0][2];
    expect(await build()).toMatchObject({ idempotencyKey: "first_loop/loop" });
    db.runs.push(run);
    expect(await build()).toBeNull();
  },
);

it.each([true, false])(
  "suppresses a deleted Loop at decision and dispatch (metered=%s)",
  async (metered) => {
    person("loop", 6, { trace: 3 });
    const options = {
      now: NOW,
      environment: loopEnvironment,
    };
    db.projects.push({
      id: "other",
      workspaceId: "ws_loop",
      createTime: NOW,
      firstTraceReceiveTime: null,
    });
    // Older deletions left only the session message.
    const retained = { projectId: "other", kind: "loop", metered };
    db.sessions.push(retained);
    await runFollowUps(options);
    expect(mail.sendOnce).not.toHaveBeenCalled();
    db.sessions.pop();
    db.sessions.push(
      { ...retained, kind: "chat" },
      { ...retained, projectId: "p_demo" },
      { ...retained, projectId: "inaccessible" },
    );
    await runFollowUps(options);
    expect(mail.sendOnce).toHaveBeenCalledTimes(1);
    const build = mail.sendOnce.mock.calls[0][2];
    expect(await build()).toMatchObject({ idempotencyKey: "first_loop/loop" });
    db.sessions.push(retained);
    expect(await build()).toBeNull();
  },
);

it.each([
  {
    statuses: [],
    suffix: "/new?from=next-steps",
    label: "Set up your first loop",
    copy: "Choose what to check and how often. Select Create loop, then Run now to check your recent traces.",
  },
  {
    statuses: ["paused", "active"],
    suffix: "/1",
    label: "Open your loop",
    copy: "Open your Loop and select Run now to check your recent traces.",
  },
  {
    statuses: ["active", "paused", "active"],
    suffix: "",
    label: "Choose a loop",
    copy: "Choose an active Loop, then select Run now to check your recent traces.",
  },
  {
    statuses: Array<string>(5).fill("active"),
    suffix: "",
    label: "Choose a loop",
    copy: "Choose an active Loop, then select Run now to check your recent traces.",
  },
])(
  "matches $label to its URL at the last millisecond with $statuses",
  async ({ statuses, suffix, label, copy }) => {
    person("loop", 8, { trace: 7 });
    db.projects.find((p) => p.id === "p_loop")!.loops = statuses.map((status, i) => ({
      status,
      id: String(i),
    }));
    const options = {
      now: new Date(+NOW - 1),
      environment: loopEnvironment,
    };
    db.github.push({ workspaceId: "ws_loop" });
    await runFollowUps(options);
    expect(mail.sendOnce).not.toHaveBeenCalled();
    db.slack.push({ workspaceId: "ws_loop" });
    await runFollowUps(options);
    expect(mail.sendOnce).toHaveBeenCalledTimes(1);
    const build = mail.sendOnce.mock.calls[0][2];
    const { text, html } = await build();
    const url = "https://app.example/projects/p_loop/loops" + suffix;
    expect(text).toContain(label + ": " + url);
    expect(html).toContain('href="' + url + '"');
    expect(html).toContain(label);
    for (const part of [text, html]) expect(part).toContain(copy);
    db.slack.pop();
    expect(await build()).toBeNull();
  },
);

it("checks deleted runs in any accessible project again before transport", async () => {
  person("loop", 6, { trace: 3 });
  const other = {
    id: "other",
    workspaceId: "ws_loop",
    firstTraceReceiveTime: null,
    createTime: NOW,
    hasDeletedLoopRuns: true,
  };
  db.projects.push(other);
  const options = { now: NOW, environment: loopEnvironment };
  const initial = await runFollowUps(options);
  expect(initial.notDue).toEqual({ nothing_due: 1 });
  expect(initial.lookupFailed).toBe(0);
  expect(mail.sendOnce).not.toHaveBeenCalled();
  other.hasDeletedLoopRuns = false;
  db.projects.find((p) => p.id === "p_demo")!.hasDeletedLoopRuns = true;
  await runFollowUps(options);
  const build = mail.sendOnce.mock.calls[0][2];
  expect(await build()).toMatchObject({ idempotencyKey: "first_loop/loop" });
  other.hasDeletedLoopRuns = true;
  expect(await build()).toBeNull();
});

it("counts lookup errors separately and continues with the next person", async () => {
  person("blocked", 6, { trace: 3 });
  person("next", 6, { trace: 3 });
  const { prisma } = await import("@traceroot/core");
  const lookup = vi.spyOn(prisma.project, "findFirst").mockRejectedValueOnce(
    Object.assign(new Error("private query for blocked@acme.test\nstack trace"), {
      code: "P1001",
    }),
  );
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const run = await runFollowUps({ now: NOW, environment: loopEnvironment });
    expect(run).toMatchObject({ considered: 2, lookupFailed: 1, failed: 0, sent: 1 });
    expect(run.notDue).toEqual({});
    expect(run.due).toEqual({ first_loop: 1 });
    expect(mail.sendOnce.mock.calls[0][1].userId).toBe("next");
    expect(warn).toHaveBeenCalledWith("[follow-ups] first_loop lookup failed", {
      userId: "blocked",
      error: "P1001",
    });
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|stack|@acme/);
  } finally {
    lookup.mockRestore();
    warn.mockRestore();
  }
});

it("releases a claim without logging the raw error when the last check fails", async () => {
  person("loop", 6, { trace: 3 });
  const { prisma } = await import("@traceroot/core");
  const { sendOnce } =
    await vi.importActual<typeof import("@traceroot/core/email")>("@traceroot/core/email");
  const lookup = vi.spyOn(prisma.project, "findFirst");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const fetchImpl = vi.fn<typeof fetch>();
  mail.sendOnce.mockImplementationOnce(sendOnce);
  mail.claim.mockImplementationOnce(async () => {
    lookup.mockRejectedValueOnce(new Error("private query detail"));
    return { id: "claim" };
  });
  mail.release.mockResolvedValueOnce({ count: 1 });
  try {
    const run = await runFollowUps({ now: NOW, environment: loopEnvironment, fetchImpl });
    expect(run).toMatchObject({ lookupFailed: 1, failed: 1, sent: 0, skipped: 0 });
    expect(mail.release).toHaveBeenCalledWith({ where: { id: "claim", sentAt: null } });
    expect(warn).toHaveBeenCalledWith("[follow-ups] first_loop lookup failed", {
      userId: "loop",
      error: "unknown",
    });
    expect(JSON.stringify([warn.mock.calls, error.mock.calls])).not.toContain(
      "private query detail",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  }
});
