/**
 * The alert mock is a scoped store rather than a fixed stub: every read and
 * write goes through the `where` the service passed, so a write that dropped
 * `projectId` or the status guard would reach the wrong row here exactly as
 * it would in production.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@prisma/client";
import type { DeletedAlertClose } from "@/lib/alerts/post-deleted-close";
import { DELETE_REASON_MESSAGE, NO_FIELDS_MESSAGE } from "./update-support";

type Where = Record<string, unknown>;

const { tx, root, order, store, postDeletedAlertClose, slack } = vi.hoisted(() => ({
  tx: {
    $queryRaw: vi.fn(),
    project: { findUnique: vi.fn() },
    workspaceMember: { findUnique: vi.fn() },
    alert: { findFirst: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
    user: { findUnique: vi.fn() },
    auditLog: { create: vi.fn() },
  },
  root: { auditLog: { create: vi.fn() } },
  order: [] as string[],
  store: new Map<string, Record<string, unknown>>(),
  postDeletedAlertClose: vi.fn<(close: DeletedAlertClose) => Promise<void>>(),
  // Only reached by the one test that runs the real send.
  slack: { resolveAlertChannel: vi.fn(), postMessage: vi.fn() },
}));
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: {
    $transaction: async (fn: (t: unknown) => unknown) => {
      const outcome = await fn(tx);
      order.push("commit");
      return outcome;
    },
    auditLog: root.auditLog,
  },
  decryptKey: (cipher: string) => `decrypted(${cipher})`,
}));
vi.mock("@traceroot/slack", () => ({
  resolveAlertChannel: slack.resolveAlertChannel,
  createSlackClient: () => ({ chat: { postMessage: slack.postMessage } }),
  buildAlertClosedBlocks: () => ({ blocks: [], color: "#1a7f4e", text: "[OK] P95 latency" }),
}));
vi.mock("@/lib/alerts/post-deleted-close", () => ({ postDeletedAlertClose }));
import { deleteAlert, setAlertStatus, updateAlert } from "./alerts";

const T0 = new Date("2026-08-12T10:00:00.000Z");
const baseRow = {
  id: "alert-1",
  projectId: "p1",
  slackEnabled: true,
  emailRecipient: null as string | null,
  name: "P95 latency",
  view: "SPANS",
  measure: "latency",
  aggregation: "p95",
  filters: [{ field: "model_name", op: "=", value: "gpt-4o" }],
  window: "10m",
  thresholdOperator: ">",
  threshold: 500,
  renotify: { mode: "EVERY", intervalMinutes: 60 },
  noDataMode: "HOLD",
  status: "ACTIVE",
  severity: "ALERT",
  severityChangedAt: T0 as Date | null,
  alertedAt: T0 as Date | null,
  lastEvaluatedAt: T0 as Date | null,
  lastError: null,
  lastErrorAt: null,
  lastNotifyStatus: null,
  lastNotifyError: null,
  lastNotifyAt: null,
  nextRunAt: new Date("2026-08-12T10:31:00.000Z") as Date | null,
  lastClaimedAt: T0 as Date | null,
  pendingClose: null as Record<string, unknown> | null,
  // Slack accepted this breach's page: the default row's page was seen.
  pageDeliveredAt: T0 as Date | null,
  createTime: T0,
  updateTime: T0,
  createdBy: "u1",
};
type Row = typeof baseRow;
const row = (overrides: Partial<Row> = {}): Row => ({ ...baseRow, ...overrides });

function matches(candidate: Record<string, unknown>, where: Where): boolean {
  if (typeof where.id === "string" && candidate.id !== where.id) return false;
  if (typeof where.projectId === "string" && candidate.projectId !== where.projectId) return false;
  if (typeof where.status === "string" && candidate.status !== where.status) return false;
  const status = where.status as { in?: string[] } | undefined;
  if (Array.isArray(status?.in) && !status.in.includes(candidate.status as string)) return false;
  // The only marker guard the services write: "still empty".
  const marker = where.pendingClose as { equals?: unknown } | undefined;
  if (marker?.equals === Prisma.DbNull && candidate.pendingClose !== null) return false;
  return true;
}
const rowsMatching = (where: Where) => [...store.values()].filter((r) => matches(r, where));
const current = () => store.get("alert-1") as Row;
/** Every write but the close marker, which rides behind a reset that cleared a page. */
const ruleWrites = () =>
  tx.alert.updateMany.mock.calls.filter(([args]) => !("pendingClose" in args.data));

const provenance = { transport: "public-api" as const };

function mockAccess(role = "MEMBER") {
  tx.project.findUnique.mockResolvedValue({ workspaceId: "w1", deleteTime: null });
  tx.workspaceMember.findUnique.mockResolvedValue({ role });
}

const update = (patch: unknown, overrides: Record<string, unknown> = {}) =>
  updateAlert({
    actorUserId: "u1",
    projectId: "p1",
    alertId: "alert-1",
    patch,
    provenance,
    ...overrides,
  } as Parameters<typeof updateAlert>[0]);

const setStatus = (status: unknown, alertId = "alert-1") =>
  setAlertStatus({ actorUserId: "u1", projectId: "p1", alertId, status, provenance });

const remove = (overrides: Record<string, unknown> = {}) =>
  deleteAlert({
    actorUserId: "u1",
    projectId: "p1",
    alertId: "alert-1",
    reason: "the rule was replaced by a detector",
    provenance,
    ...overrides,
  } as Parameters<typeof deleteAlert>[0]);

beforeEach(() => {
  order.length = 0;
  store.clear();
  store.set("alert-1", row());
  store.set("other-1", row({ id: "other-1", projectId: "p-other", name: "Elsewhere" }));
  for (const model of [tx.project, tx.workspaceMember, tx.alert, tx.user, tx.auditLog]) {
    for (const fn of Object.values(model)) fn.mockReset();
  }
  tx.$queryRaw.mockReset();
  tx.$queryRaw.mockImplementation(async () => {
    order.push("lock");
    return [];
  });
  tx.alert.findFirst.mockImplementation(
    async ({ where, select }: { where: Where; select: Record<string, boolean> }) => {
      const [found] = rowsMatching(where);
      return found ? Object.fromEntries(Object.keys(select).map((key) => [key, found[key]])) : null;
    },
  );
  tx.alert.updateMany.mockImplementation(async ({ where, data }: { where: Where; data: Where }) => {
    order.push("write");
    const rows = rowsMatching(where);
    for (const r of rows) store.set(r.id as string, { ...r, ...data });
    return { count: rows.length };
  });
  tx.alert.deleteMany.mockImplementation(async ({ where }: { where: Where }) => {
    order.push("delete");
    const rows = rowsMatching(where);
    for (const r of rows) store.delete(r.id as string);
    return { count: rows.length };
  });
  postDeletedAlertClose.mockReset();
  slack.resolveAlertChannel.mockReset().mockResolvedValue({ ok: true });
  slack.postMessage.mockReset();
  postDeletedAlertClose.mockImplementation(async () => {
    order.push("slack");
  });
  tx.user.findUnique.mockResolvedValue({ name: "Ada", email: "ada@example.com" });
  root.auditLog.create.mockReset();
  root.auditLog.create.mockImplementation(async () => {
    order.push("audit");
    return {};
  });
});

it("protects saved recipients across demo member writes and permits the demo admin", async () => {
  vi.stubEnv("DEMO_WORKSPACE_ID", "w1");
  try {
    mockAccess("MEMBER");
    store.set("alert-1", row({ emailRecipient: "pager@example.com" }));
    const forbidden = { ok: false, status: 403, error: "Not available in the demo workspace" };
    expect(await update({ name: baseRow.name })).toEqual(forbidden);
    expect(await setStatus("ACTIVE")).toEqual(forbidden);
    expect(await remove()).toEqual(forbidden);
    expect(tx.alert.findFirst).not.toHaveBeenCalled();
    mockAccess("ADMIN");
    expect(await update({ name: baseRow.name })).toMatchObject({
      ok: true,
      data: { channels: { email: "pager@example.com" } },
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("updateAlert", () => {
  it("changes only this rule's channels, retains them on rename, and skips unchanged channel checks", async () => {
    mockAccess();
    vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://localhost");
    try {
      const channels = { slack: false, email: "oncall@example.com" };
      expect(await update({ channels })).toMatchObject({
        ok: true,
        changed: ["channels"],
        stateReset: false,
        data: { channels },
      });
      expect(current()).toMatchObject({ slackEnabled: false, emailRecipient: channels.email });
      vi.stubEnv("TRACEROOT_SMTP_URL", "");
      expect(await update({ name: "Renamed", channels })).toMatchObject({
        ok: true,
        changed: ["name"],
      });
      expect(await update({ name: "New name" })).toMatchObject({ ok: true, data: { channels } });
      expect(await update({ channels: { slack: true, email: null } })).toMatchObject({
        ok: true,
        data: { channels: { slack: true, email: null } },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects an unavailable selected Slack channel when changing or resuming the rule", async () => {
    mockAccess();
    slack.resolveAlertChannel.mockResolvedValue({ ok: false, reason: "no-channel" });
    store.set("alert-1", row({ slackEnabled: false, emailRecipient: "me@example.com" }));
    expect(await update({ channels: { slack: true, email: null } })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(current().emailRecipient).toBe("me@example.com");
    store.set("alert-1", row({ status: "PAUSED" }));
    expect(await setStatus("ACTIVE")).toMatchObject({ ok: false, status: 400 });
    expect(current().status).toBe("PAUSED");
    store.set("alert-1", row({ status: "PARKED" }));
    expect(await update({ threshold: 900 })).toMatchObject({ ok: false, status: 400 });
    expect(current().status).toBe("PARKED");
  });

  it.each([
    {
      state: "after an SMTP 550",
      lastNotifyStatus: "FAILED",
      lastNotifyError: "permanent-email-error",
    },
    { state: "while the original job is in flight", lastNotifyStatus: null, lastNotifyError: null },
  ])("re-arms a wholly undelivered breach $state when its email is corrected", async (delivery) => {
    mockAccess();
    store.set("alert-1", {
      ...row({ slackEnabled: false, emailRecipient: "typo@example.com", pageDeliveredAt: null }),
      renotify: { mode: "OFF" },
      lastNotifyStatus: delivery.lastNotifyStatus,
      lastNotifyError: delivery.lastNotifyError,
    });
    const channels = { slack: false, email: "oncall@example.com" };
    vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://localhost");
    try {
      expect(await update({ channels })).toMatchObject({
        ok: true,
        changed: ["channels"],
        stateReset: true,
        pageCleared: true,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    // The old job loses its emission stamp, and a fresh reading can open a page
    // even with renotify off. No recipient needs a close for the discarded page.
    expect(current()).toMatchObject({
      severity: "UNKNOWN",
      alertedAt: null,
      pageDeliveredAt: null,
      pendingClose: null,
      lastClaimedAt: null,
      lastNotifyError: null,
      emailRecipient: channels.email,
    });
  });

  it("invalidates a claim made before the first page without changing its reading", async () => {
    mockAccess();
    store.set(
      "alert-1",
      row({
        severity: "OK",
        alertedAt: null,
        pageDeliveredAt: null,
        slackEnabled: false,
        emailRecipient: "old@example.com",
      }),
    );
    const editedAt = Date.now();
    expect(await update({ channels: { slack: true, email: null } })).toMatchObject({
      ok: true,
      stateReset: false,
      pageCleared: false,
    });
    // The evaluation that captured the old address cannot write a breach for it.
    expect(current()).toMatchObject({ severity: "OK", lastEvaluatedAt: T0, lastClaimedAt: null });
    expect(current().nextRunAt!.getTime()).toBeGreaterThanOrEqual(editedAt);
  });

  it("keeps a delivered opening page and its recipient when adding a second channel", async () => {
    mockAccess();
    const email = "oncall@example.com";
    store.set("alert-1", {
      ...row({ slackEnabled: false, emailRecipient: email }),
      pageEmailRecipient: email,
      pageSlackChannelId: null,
      renotify: { mode: "OFF" },
    });
    vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://localhost");
    try {
      expect(await update({ channels: { slack: true, email } })).toMatchObject({
        ok: true,
        stateReset: false,
        pageCleared: false,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(current()).toMatchObject({
      severity: "ALERT",
      alertedAt: T0,
      pageDeliveredAt: T0,
      lastClaimedAt: null,
      pageEmailRecipient: email,
      pageSlackChannelId: null,
      pendingClose: null,
    });
    expect(tx.alert.findFirst.mock.calls[0][0].select).toMatchObject({
      pageDeliveredAt: true,
      pageEmailRecipient: true,
      pageSlackChannelId: true,
    });
  });

  it("clears a pending email retry when the editor replaces that recipient", async () => {
    mockAccess();
    store.set("alert-1", {
      ...row({ emailRecipient: "old@example.com" }),
      pageSlackChannelId: "C_ONCALL",
      lastNotifyStatus: "DELIVERED",
      lastNotifyError: "partial-smtp-not-configured",
    });
    vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://localhost");
    try {
      expect(await update({ channels: { slack: true, email: "new@example.com" } })).toMatchObject({
        ok: true,
        stateReset: false,
      });
      expect(current()).toMatchObject({ lastNotifyError: null, pageSlackChannelId: "C_ONCALL" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns 404 for a missing project, the same 404 for a non-member, and 403 for a VIEWER", async () => {
    tx.project.findUnique.mockResolvedValue(null);
    expect(await update({ name: "New" })).toEqual({
      ok: false,
      status: 404,
      error: "Project not found",
    });
    tx.project.findUnique.mockResolvedValue({ workspaceId: "w1", deleteTime: null });
    tx.workspaceMember.findUnique.mockResolvedValue(null);
    expect(await update({ name: "New" })).toEqual({
      ok: false,
      status: 404,
      error: "Project not found",
    });
    mockAccess("VIEWER");
    expect(await update({ name: "New" })).toEqual({
      ok: false,
      status: 403,
      error: "Requires MEMBER role or higher",
    });
    expect(tx.alert.findFirst).not.toHaveBeenCalled();
  });

  it("rejects an empty patch, a malformed field and an undeclared filter with 400 before reading the alert", async () => {
    mockAccess();
    expect(await update({})).toEqual({ ok: false, status: 400, error: NO_FIELDS_MESSAGE });
    expect(await update({ window: "3m" })).toEqual({
      ok: false,
      status: 400,
      error: "Invalid window",
    });
    expect(await update({ name: null })).toMatchObject({ ok: false, status: 400 });
    expect(await update({ filters: [{ field: "service_name", op: "=", value: "api" }] })).toEqual({
      ok: false,
      status: 400,
      error: 'Alerts cannot filter on "service_name"',
    });
    expect(tx.alert.findFirst).not.toHaveBeenCalled();
  });

  it("returns 404 for an alert in another project, identical to an unknown id, leaving the row as it was", async () => {
    mockAccess();
    expect(await update({ name: "Renamed" }, { alertId: "other-1" })).toEqual({
      ok: false,
      status: 404,
      error: "Alert not found",
    });
    expect(await update({ name: "Renamed" }, { alertId: "missing" })).toEqual({
      ok: false,
      status: 404,
      error: "Alert not found",
    });
    expect(store.get("other-1")?.name).toBe("Elsewhere");
    expect(tx.alert.updateMany).not.toHaveBeenCalled();
  });

  it("answers a patch equal to the stored rule as a no-op: no write, no audit, the record as read", async () => {
    mockAccess();
    const r = await update({
      name: "P95 latency",
      threshold: 500,
      filters: [{ field: "model_name", op: "=", value: "gpt-4o" }],
      renotify: { mode: "EVERY", intervalMinutes: 60 },
    });
    expect(r).toEqual({
      ok: true,
      changed: [],
      stateReset: false,
      pageCleared: false,
      data: expect.objectContaining({
        id: "alert-1",
        name: "P95 latency",
        creator: "Ada",
        threshold: 500,
      }),
    });
    // Read for the close gate, never answered: the stored row has it set.
    expect(current().pageDeliveredAt).not.toBeNull();
    expect(r.ok && r.data).not.toHaveProperty("pageDeliveredAt");
    expect(tx.alert.updateMany).not.toHaveBeenCalled();
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("applies a rename through a project-scoped write, leaving the evaluation state and the page alone", async () => {
    mockAccess();
    const r = await update(
      { name: "Renamed" },
      { provenance: { transport: "agent", agentSessionId: "as1" } },
    );
    expect(r).toMatchObject({ ok: true, changed: ["name"], stateReset: false, pageCleared: false });
    expect(current().name).toBe("Renamed");
    expect(current().severity).toBe("ALERT");
    expect(current().lastClaimedAt).not.toBeNull();
    expect(tx.alert.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.alert.updateMany.mock.calls[0][0]).toEqual({
      where: { id: "alert-1", projectId: "p1" },
      data: { name: "Renamed" },
    });
    expect(order).toEqual(["lock", "write", "commit", "audit"]);
    expect(root.auditLog.create).toHaveBeenCalledWith({
      data: {
        actorUserId: "u1",
        operation: "update_alert",
        resourceType: "alert",
        resourceId: "alert-1",
        workspaceId: "w1",
        projectId: "p1",
        summary: { changed: ["name"] },
        transport: "agent",
        agentSessionId: "as1",
      },
    });
  });

  it("resets the alert to a cold start on a rule change and reports the page it cleared", async () => {
    mockAccess();
    const r = await update({ threshold: 999 });
    expect(r).toMatchObject({
      ok: true,
      changed: ["threshold"],
      stateReset: true,
      pageCleared: true,
    });
    const stored = current();
    expect(stored.threshold).toBe(999);
    expect(stored.severity).toBe("UNKNOWN");
    expect(stored.severityChangedAt).toBeNull();
    expect(stored.alertedAt).toBeNull();
    // Nulling the claim token stops an in-flight worker writing back, and the
    // reset reschedules rather than unscheduling.
    expect(stored.lastClaimedAt).toBeNull();
    expect(stored.nextRunAt).toBeInstanceOf(Date);
  });

  describe("the close it leaves for the page it cleared", () => {
    it("names the edit and who made it, inside the transaction that voided the page", async () => {
      mockAccess();
      await update({ threshold: 999 }, { actorUserId: "u7" });

      expect(current().pendingClose).toEqual({
        reason: "edited",
        actorUserId: "u7",
        at: expect.any(String),
        targets: { slack: "" },
      });
      // The marker is the last write before the commit: neither lands without the other.
      expect(order.slice(-3)).toEqual(["write", "commit", "audit"]);
      // And the row was locked before anything read or wrote it. Whether a page
      // is being discarded is decided from that read, so a tick must not be able
      // to raise one between the read and the reset.
      expect(order[0]).toBe("lock");
      const [strings, ...values] = tx.$queryRaw.mock.calls[0] as [string[], ...unknown[]];
      expect(strings.join("?")).toBe(
        "SELECT id FROM alerts WHERE id = ? AND project_id = ? FOR UPDATE",
      );
      expect(values).toEqual(["alert-1", "p1"]);
      expect(tx.alert.updateMany.mock.calls.at(-1)?.[0].where).toEqual({
        id: "alert-1",
        projectId: "p1",
        pendingClose: { equals: Prisma.DbNull },
      });
    });

    it("leaves none when the edit cleared no page, or changed nothing that is evaluated", async () => {
      mockAccess();
      await update({ name: "Renamed" });
      expect(current().pendingClose).toBeNull();

      store.set("alert-1", row({ severity: "OK", alertedAt: null }));
      await update({ threshold: 999 });
      expect(current().pendingClose).toBeNull();
    });

    it("keeps the first marker when the rule is edited again before the close goes out", async () => {
      mockAccess();
      await update({ threshold: 999 }, { actorUserId: "u7" });
      const first = current().pendingClose;

      // The second edit finds no page to clear, the first having reset the state.
      expect(await update({ threshold: 1200 }, { actorUserId: "u8" })).toMatchObject({
        stateReset: true,
        pageCleared: false,
      });
      expect(current().pendingClose).toEqual(first);
    });

    it("leaves none for a page that never reached Slack, though the page is still cleared", async () => {
      mockAccess();
      // Still retrying against Slack when the edit lands: the job is then dropped as
      // superseded, so an [OK] would close an [ALERT] the channel never saw.
      store.set("alert-1", row({ pageDeliveredAt: null }));

      expect(await update({ threshold: 999 })).toMatchObject({
        stateReset: true,
        pageCleared: true,
      });
      expect(current().pendingClose).toBeNull();
      expect(current().pageDeliveredAt).toBeNull();
      // Read under the lock with the rest of the state it decides from.
      expect(tx.alert.findFirst.mock.calls[0][0].select).toMatchObject({ pageDeliveredAt: true });
    });

    it("leaves one while a renotify retries, since an earlier page of the breach was seen", async () => {
      mockAccess();
      // The renotify re-stamped `alertedAt` and has not been delivered, but the
      // breach's first page was: the channel has an [ALERT] open.
      store.set(
        "alert-1",
        row({ alertedAt: new Date("2026-08-12T11:00:00.000Z"), pageDeliveredAt: T0 }),
      );

      await update({ threshold: 999 });
      expect(current().pendingClose).toMatchObject({ reason: "edited" });
    });

    it("does not overwrite a marker still standing beside a page raised since", async () => {
      mockAccess();
      const waiting = { reason: "resumed", actorUserId: "u3", at: "2026-08-12T09:00:00.000Z" };
      store.set("alert-1", row({ pendingClose: waiting }));

      expect(await update({ threshold: 999 })).toMatchObject({ pageCleared: true });
      expect(current().pendingClose).toEqual(waiting);
    });
  });

  it("reports no cleared page when the state it voided held none", async () => {
    mockAccess();
    store.set("alert-1", row({ severity: "OK", alertedAt: null }));
    expect(await update({ noDataMode: "ZERO" })).toMatchObject({
      changed: ["no_data_mode"],
      stateReset: true,
      pageCleared: false,
    });
    store.set("alert-1", row({ severity: "NO_DATA" }));
    expect(await update({ window: "30m" })).toMatchObject({ stateReset: true, pageCleared: true });
  });

  it("names every changed field in public form and canonicalizes the filters it stores", async () => {
    mockAccess();
    const r = await update({
      thresholdOperator: "<",
      filters: [
        { field: "metadata", key: "tenant", op: "=", value: "acme" },
        { field: "environment", key: "tenant", op: "=", value: "prod" },
      ],
    });
    expect(r).toMatchObject({ changed: ["filters", "threshold_operator"] });
    expect(current().filters).toEqual([
      { field: "environment", op: "=", value: "prod" },
      { field: "metadata", key: "tenant", op: "=", value: "acme" },
    ]);
  });

  describe("the merged rule, not the patch alone, is what must be evaluable", () => {
    const spanFilter = [{ field: "span_kind", op: "=", value: "LLM" }];

    it("refuses a filters-only edit that the stored measure cannot carry", async () => {
      mockAccess();
      store.set("alert-1", row({ measure: "unique_user_ids", aggregation: "uniq", filters: [] }));
      expect(await update({ filters: spanFilter })).toEqual({
        ok: false,
        status: 400,
        error: "Invalid aggregation for measure",
      });
      expect(current().filters).toEqual([]);
    });

    it("refuses an aggregation-only edit invalid against the stored measure, and a measure outside the view", async () => {
      mockAccess();
      expect(await update({ aggregation: "count" })).toEqual({
        ok: false,
        status: 400,
        error: "Invalid aggregation for measure",
      });
      expect(await update({ measure: "not_a_measure" })).toEqual({
        ok: false,
        status: 400,
        error: "Invalid measure for view",
      });
      expect(tx.alert.updateMany).not.toHaveBeenCalled();
    });

    it("accepts the same measure edit once the filters are cleared in the same patch", async () => {
      mockAccess();
      expect(
        await update({ measure: "unique_user_ids", aggregation: "uniq", filters: [] }),
      ).toMatchObject({
        ok: true,
        changed: ["measure", "aggregation", "filters"],
      });
      expect(current().measure).toBe("unique_user_ids");
    });

    it("refuses a name-only rename of a rule stored with a span_kind or status no span has", async () => {
      mockAccess();
      // #2550: the stored dead value blocks any edit, even one that does not
      // touch the filters — the rename would otherwise save the rule again
      // with the dead filter still in it.
      store.set(
        "alert-1",
        row({ filters: [{ field: "span_kind", op: "=", value: "GENERATION" }] }),
      );
      expect(await update({ name: "Renamed" })).toEqual({
        ok: false,
        status: 400,
        error:
          '"span_kind" must be one of LLM, AGENT, TOOL, SPAN, DECISION, EVALUATION, TASK, SCORER',
      });
      expect(tx.alert.updateMany).not.toHaveBeenCalled();
      expect(current().name).toBe(baseRow.name);

      store.set("alert-1", row({ filters: [{ field: "status", op: "=", value: "PENDING" }] }));
      expect(await update({ name: "Renamed" })).toEqual({
        ok: false,
        status: 400,
        error: '"status" must be one of OK, ERROR',
      });
      expect(tx.alert.updateMany).not.toHaveBeenCalled();
      expect(current().name).toBe(baseRow.name);
    });

    it("still renames a rule stored with valid span_kind and status filters", async () => {
      mockAccess();
      store.set(
        "alert-1",
        row({
          filters: [
            { field: "span_kind", op: "=", value: "LLM" },
            { field: "status", op: "=", value: "ERROR" },
          ],
        }),
      );
      expect(await update({ name: "Renamed" })).toMatchObject({ ok: true, changed: ["name"] });
      expect(current().name).toBe("Renamed");
    });
  });

  describe("the merged condition, not the patch alone, is what must be able to fire and clear", () => {
    it("refuses a threshold-only edit below zero on the stored latency measure", async () => {
      mockAccess();
      expect(await update({ threshold: -5 })).toEqual({
        ok: false,
        status: 400,
        error: "Threshold must be zero or more: latency can never be negative",
      });
      expect(tx.alert.updateMany).not.toHaveBeenCalled();
      expect(current().threshold).toBe(500);
    });

    it("renames a rule stored with a negative threshold when the PATCH repeats its condition, as the form does", async () => {
      mockAccess();
      // Stored as the Decimal the column reads back, compared as the number the patch carries.
      store.set("alert-1", { ...row(), threshold: new Prisma.Decimal(-5) });
      expect(
        await update({
          name: "Renamed",
          view: "SPANS",
          measure: "latency",
          thresholdOperator: ">",
          threshold: -5,
        }),
      ).toMatchObject({ ok: true, changed: ["name"] });
      expect(current().name).toBe("Renamed");
    });

    it("refuses a PATCH that moves a stored negative threshold to another negative one", async () => {
      mockAccess();
      store.set("alert-1", row({ threshold: -5 }));
      expect(await update({ threshold: -6, name: "Renamed" })).toEqual({
        ok: false,
        status: 400,
        error: "Threshold must be zero or more: latency can never be negative",
      });
      expect(tx.alert.updateMany).not.toHaveBeenCalled();
      expect(current()).toMatchObject({ name: baseRow.name, threshold: -5 });
    });

    it("refuses a measure-only edit on a rule stored with a negative threshold, naming the new measure", async () => {
      mockAccess();
      store.set("alert-1", row({ threshold: -5 }));
      expect(await update({ measure: "cost" })).toEqual({
        ok: false,
        status: 400,
        error: "Threshold must be zero or more: cost can never be negative",
      });
      expect(tx.alert.updateMany).not.toHaveBeenCalled();
      expect(current()).toMatchObject({ measure: "latency", threshold: -5 });
    });

    it("refuses an operator-only edit to `>=` against the stored zero threshold", async () => {
      mockAccess();
      // Stored as the Decimal the column reads back, which is not `=== 0`.
      store.set("alert-1", { ...row(), threshold: new Prisma.Decimal(0) });
      expect(await update({ thresholdOperator: ">=" })).toEqual({
        ok: false,
        status: 400,
        error: "This alert would fire on every window with data: latency can never be negative",
      });
      expect(tx.alert.updateMany).not.toHaveBeenCalled();
    });

    it("still renames and pauses a rule stored with a negative threshold, since neither touches its condition", async () => {
      mockAccess();
      store.set("alert-1", row({ threshold: -5 }));
      expect(await update({ name: "Renamed" })).toMatchObject({ ok: true, changed: ["name"] });
      expect(await setStatus("PAUSED")).toMatchObject({ ok: true, changed: ["status"] });
      expect(current()).toMatchObject({ name: "Renamed", status: "PAUSED", threshold: -5 });
    });

    it("renames a stored `< -5` NOTIFY rule and accepts a threshold-only edit onto `< 0`", async () => {
      mockAccess();
      store.set("alert-1", row({ thresholdOperator: "<", threshold: -5, noDataMode: "NOTIFY" }));
      expect(await update({ name: "Renamed" })).toMatchObject({ ok: true, changed: ["name"] });
      expect(await update({ threshold: 0 })).toMatchObject({ ok: true, changed: ["threshold"] });
      expect(current()).toMatchObject({
        name: "Renamed",
        thresholdOperator: "<",
        threshold: 0,
        noDataMode: "NOTIFY",
      });
    });
  });

  describe("a parked rule re-arms on the edit that replaces what it was parked on", () => {
    beforeEach(() => {
      mockAccess();
      store.set("alert-1", row({ status: "PARKED" }));
    });

    it("starts the rule again, cold, through the status compare-and-set when the edit rewrites the rule", async () => {
      expect(await update({ threshold: 999 })).toMatchObject({ ok: true, stateReset: true });
      expect(current().status).toBe("ACTIVE");
      expect(current().severity).toBe("UNKNOWN");
      expect(current().lastClaimedAt).toBeNull();
      expect(tx.alert.updateMany.mock.calls[0][0].where).toEqual({
        id: "alert-1",
        projectId: "p1",
        status: "PARKED",
      });
      expect(ruleWrites()).toHaveLength(1);
    });

    it("counts a renotify edit, which the evaluated rule does not include, and reports the reset it applied", async () => {
      expect(await update({ renotify: { mode: "OFF" } })).toMatchObject({
        changed: ["renotify"],
        stateReset: true,
      });
      expect(current().status).toBe("ACTIVE");
    });

    it("leaves it parked on a rename, which changes nothing the evaluator refused", async () => {
      expect(await update({ name: "Renamed" })).toMatchObject({
        changed: ["name"],
        stateReset: false,
      });
      expect(current().status).toBe("PARKED");
      expect(current().name).toBe("Renamed");
    });

    it("leaves it parked on a renotify equal to the stored one: nothing was edited", async () => {
      expect(await update({ renotify: { mode: "EVERY", intervalMinutes: 60 } })).toMatchObject({
        changed: [],
      });
      expect(current().status).toBe("PARKED");
    });

    it("voids a claim still in flight on an active rule, so a delayed park cannot re-park a renotify repair", async () => {
      store.set("alert-1", row({ status: "ACTIVE" }));
      const r = await update({ renotify: { mode: "OFF" } });
      expect(r).toMatchObject({ changed: ["renotify"], stateReset: false });
      const stored = current();
      expect(stored.status).toBe("ACTIVE");
      expect(stored.lastClaimedAt).toBeNull();
      expect(stored.nextRunAt!.getTime()).toBeGreaterThan(baseRow.nextRunAt!.getTime());
      // Renotify is not the evaluated rule: the severity it stood at is kept.
      expect(stored.severity).toBe("ALERT");
      expect(stored.alertedAt).toEqual(baseRow.alertedAt);
    });

    it("re-arms on the current status, not the one read before a concurrent tick parked it", async () => {
      store.set("alert-1", row({ status: "ACTIVE" }));
      tx.alert.findFirst.mockImplementationOnce(async () => {
        const stale = { ...current() };
        store.set("alert-1", { ...stale, status: "PARKED" });
        return stale;
      });
      expect(await update({ threshold: 999 })).toMatchObject({ ok: true, stateReset: true });
      expect(current().status).toBe("ACTIVE");
      expect(current().threshold).toBe(999);
    });

    it("retries the CAS once when a tick parks the rule between the check and the fallback write", async () => {
      store.set("alert-1", row({ status: "ACTIVE" }));
      // The first updateMany is the CAS check; it finds the row ACTIVE, and a
      // tick lands its park right after.
      tx.alert.updateMany.mockImplementationOnce(
        async ({ where, data }: { where: Where; data: Where }) => {
          const rows = rowsMatching(where);
          for (const r of rows) store.set(r.id as string, { ...r, ...data });
          store.set("alert-1", { ...current(), status: "PARKED" });
          return { count: rows.length };
        },
      );
      expect(await update({ threshold: 999 })).toMatchObject({ ok: true });
      expect(current().status).toBe("ACTIVE");
      expect(current().threshold).toBe(999);
      expect(ruleWrites()).toHaveLength(3);
    });
  });

  it("returns 404 when the row vanishes between the read and the write", async () => {
    mockAccess();
    tx.alert.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await update({ name: "Renamed" })).toEqual({
      ok: false,
      status: 404,
      error: "Alert not found",
    });
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });
});

describe("setAlertStatus", () => {
  it("returns 404 for a missing project and 403 for a VIEWER", async () => {
    tx.project.findUnique.mockResolvedValue(null);
    expect(await setStatus("PAUSED")).toEqual({
      ok: false,
      status: 404,
      error: "Project not found",
    });
    mockAccess("VIEWER");
    expect(await setStatus("PAUSED")).toEqual({
      ok: false,
      status: 403,
      error: "Requires MEMBER role or higher",
    });
  });

  it("rejects a status outside the settable pair, PARKED included", async () => {
    mockAccess();
    expect(await setStatus("PARKED")).toMatchObject({ ok: false, status: 400 });
    expect(await setStatus("DELETED")).toMatchObject({ ok: false, status: 400 });
    expect(await setStatus(undefined)).toMatchObject({ ok: false, status: 400 });
    expect(tx.alert.updateMany).not.toHaveBeenCalled();
  });

  it("404s an id that is missing or in another project", async () => {
    mockAccess();
    expect(await setStatus("PAUSED", "missing")).toEqual({
      ok: false,
      status: 404,
      error: "Alert not found",
    });
    expect(await setStatus("PAUSED", "other-1")).toEqual({
      ok: false,
      status: 404,
      error: "Alert not found",
    });
    expect(store.get("other-1")?.status).toBe("ACTIVE");
  });

  it("pauses through a project-scoped write, keeping the severity it stopped at, and audits", async () => {
    mockAccess();
    const r = await setStatus("PAUSED");
    expect(r).toMatchObject({
      ok: true,
      changed: ["status"],
      stateReset: false,
      pageCleared: false,
      data: expect.objectContaining({ status: "PAUSED", severity: "ALERT" }),
    });
    expect(tx.alert.updateMany.mock.calls[0][0]).toEqual({
      where: { id: "alert-1", projectId: "p1", status: "ACTIVE" },
      data: { status: "PAUSED" },
    });
    expect(root.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        operation: "set_alert_status",
        resourceId: "alert-1",
        summary: { changed: ["status"], status: "PAUSED" },
      }),
    });
  });

  it("resumes as a cold start, because the paused gap was never evaluated, and reports the page it cleared", async () => {
    mockAccess();
    store.set("alert-1", row({ status: "PAUSED" }));
    const r = await setStatus("ACTIVE");
    expect(r).toMatchObject({ ok: true, changed: ["status"], stateReset: true, pageCleared: true });
    const stored = current();
    expect(stored.status).toBe("ACTIVE");
    expect(stored.severity).toBe("UNKNOWN");
    expect(stored.alertedAt).toBeNull();
    expect(stored.pageDeliveredAt).toBeNull();
    expect(stored.lastClaimedAt).toBeNull();
    expect(tx.alert.updateMany.mock.calls[0][0].where).toEqual({
      id: "alert-1",
      projectId: "p1",
      status: { in: ["PAUSED", "PARKED"] },
    });
    // The page it cleared is closed by the worker, off this marker.
    expect(stored.pendingClose).toMatchObject({ reason: "resumed", actorUserId: "u1" });
    // Read under the same row lock an edit takes, for the same reason.
    expect(order[0]).toBe("lock");
  });

  it("leaves no close when it resumes a rule whose page never reached Slack", async () => {
    mockAccess();
    store.set("alert-1", row({ status: "PAUSED", pageDeliveredAt: null }));

    expect(await setStatus("ACTIVE")).toMatchObject({ stateReset: true, pageCleared: true });
    expect(current().pendingClose).toBeNull();
    expect(tx.alert.findFirst.mock.calls[0][0].select).toMatchObject({ pageDeliveredAt: true });
  });

  it("leaves no close when it pauses, or resumes a rule that held no page", async () => {
    mockAccess();
    await setStatus("PAUSED");
    expect(current().pendingClose).toBeNull();

    store.set("alert-1", row({ status: "PAUSED", severity: "OK", alertedAt: null }));
    await setStatus("ACTIVE");
    expect(current().pendingClose).toBeNull();
  });

  it("resumes a parked rule the same way, as the operator's retry of it", async () => {
    mockAccess();
    store.set("alert-1", row({ status: "PARKED", severity: "OK", alertedAt: null }));
    expect(await setStatus("ACTIVE")).toMatchObject({
      ok: true,
      stateReset: true,
      pageCleared: false,
    });
    expect(current().status).toBe("ACTIVE");
    expect(current().severity).toBe("UNKNOWN");
  });

  it("answers the status it already has with 200 and an empty changed, writing nothing", async () => {
    mockAccess();
    const active = await setStatus("ACTIVE");
    expect(active).toMatchObject({ ok: true, changed: [], stateReset: false });
    expect(current()).toEqual(baseRow);
    store.set("alert-1", row({ status: "PAUSED" }));
    const paused = await setStatus("PAUSED");
    expect(paused).toMatchObject({ ok: true, changed: [] });
    // Read for the close gate, never answered: the stored row has it set.
    expect(baseRow.pageDeliveredAt).not.toBeNull();
    for (const r of [active, paused]) {
      expect(r.ok && r.data).not.toHaveProperty("pageDeliveredAt");
    }
    expect(tx.alert.updateMany).not.toHaveBeenCalled();
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("refuses to pause a parked rule, keeping PARKED the evaluator's verdict", async () => {
    mockAccess();
    store.set("alert-1", row({ status: "PARKED" }));
    expect(await setStatus("PAUSED")).toEqual({
      ok: false,
      status: 409,
      error: "This alert was parked by the evaluator; resume it to run it again.",
    });
    expect(current().status).toBe("PARKED");
  });

  it("answers a resume that raced another resume to ACTIVE as the no-op, not as parked", async () => {
    mockAccess();
    store.set("alert-1", row({ status: "PAUSED" }));
    tx.alert.findFirst.mockImplementationOnce(async () => {
      const stale = { ...current() };
      store.set("alert-1", { ...stale, status: "ACTIVE" });
      return stale;
    });
    expect(await setStatus("ACTIVE")).toMatchObject({ ok: true, changed: [], stateReset: false });
    expect(current().status).toBe("ACTIVE");
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("answers a pause that raced another pause to PAUSED as the no-op, auditing nothing", async () => {
    mockAccess();
    tx.alert.findFirst.mockImplementationOnce(async () => {
      const stale = { ...current() };
      store.set("alert-1", { ...stale, status: "PAUSED" });
      return stale;
    });
    expect(await setStatus("PAUSED")).toMatchObject({
      ok: true,
      changed: [],
      stateReset: false,
      pageCleared: false,
    });
    expect(tx.alert.updateMany).toHaveBeenCalledTimes(1);
    expect(current().status).toBe("PAUSED");
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("refuses the pause with the same 409 when a tick parks the rule between the read and the write", async () => {
    mockAccess();
    tx.alert.findFirst.mockImplementationOnce(async () => {
      const stale = { ...current() };
      store.set("alert-1", { ...stale, status: "PARKED" });
      return stale;
    });
    expect(await setStatus("PAUSED")).toMatchObject({ ok: false, status: 409 });
    expect(current().status).toBe("PARKED");
  });
});

describe("deleteAlert", () => {
  it("refuses a missing reason before reading anything", async () => {
    expect(await remove({ reason: "  " })).toEqual({
      ok: false,
      status: 400,
      error: DELETE_REASON_MESSAGE,
    });
    expect(tx.project.findUnique).not.toHaveBeenCalled();
  });

  it("returns 404 for a missing project, 403 for a VIEWER, and 404 for an alert in another project", async () => {
    tx.project.findUnique.mockResolvedValue(null);
    expect(await remove()).toEqual({ ok: false, status: 404, error: "Project not found" });
    mockAccess("VIEWER");
    expect(await remove()).toEqual({
      ok: false,
      status: 403,
      error: "Requires MEMBER role or higher",
    });
    mockAccess();
    expect(await remove({ alertId: "other-1" })).toEqual({
      ok: false,
      status: 404,
      error: "Alert not found",
    });
    expect(store.has("other-1")).toBe(true);
  });

  it("deletes through a project-scoped statement, reports the open page, and audits the reason", async () => {
    mockAccess();
    expect(await remove()).toEqual({
      ok: true,
      data: { id: "alert-1", name: "P95 latency" },
      reason: "the rule was replaced by a detector",
      pageCleared: true,
    });
    expect(store.has("alert-1")).toBe(false);
    expect(tx.alert.deleteMany).toHaveBeenCalledWith({ where: { id: "alert-1", projectId: "p1" } });
    // The close goes out only once the delete is durable.
    expect(order).toEqual(["lock", "delete", "commit", "audit", "slack"]);
    // The lock has to land before the read: read first, a tick could take the
    // marker in between and the close would go out twice.
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.alert.findFirst.mock.invocationCallOrder[0],
    );
    expect(root.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        operation: "delete_alert",
        resourceType: "alert",
        resourceId: "alert-1",
        summary: {
          name: "P95 latency",
          reason: "the rule was replaced by a detector",
          pageCleared: true,
          slackEnabled: true,
        },
      }),
    });
  });

  it("keeps only the final email route fingerprint for a close already taken by a worker", async () => {
    const { deletedAlertEmailFingerprint } = await import("@traceroot/core/email");
    mockAccess();
    const email = "oncall@example.com";
    store.set(
      "alert-1",
      row({
        severity: "UNKNOWN",
        alertedAt: null,
        pageDeliveredAt: null,
        pendingClose: null,
        emailRecipient: email,
        slackEnabled: false,
      }),
    );
    await remove();
    expect(postDeletedAlertClose).not.toHaveBeenCalled();
    const { summary } = root.auditLog.create.mock.lastCall![0].data;
    expect(summary.slackEnabled).toBe(false);
    expect(summary.emailRoute).toBe(deletedAlertEmailFingerprint("alert-1", email));
    expect(JSON.stringify(summary)).not.toContain(email);
  });

  it("reports no page when none was open, and 404s a second delete of the same id", async () => {
    mockAccess();
    store.set("alert-1", row({ severity: "OK", alertedAt: null }));
    expect(await remove()).toMatchObject({ ok: true, pageCleared: false });
    expect(await remove()).toEqual({ ok: false, status: 404, error: "Alert not found" });
  });

  describe("the close it sends for the page it took with it", () => {
    it("sends it once committed and audited, naming the rule and who deleted it", async () => {
      mockAccess();
      await remove({ actorUserId: "u2" });
      expect(postDeletedAlertClose).toHaveBeenCalledTimes(1);
      expect(postDeletedAlertClose).toHaveBeenCalledWith({
        projectId: "p1",
        alertId: "alert-1",
        name: "P95 latency",
        actorName: "Ada",
        targets: { slack: "" },
      });
      // The channel's readers need not have access to the project, so the address
      // the app would fall back to is not even selected.
      expect(tx.user.findUnique).toHaveBeenCalledWith({
        where: { id: "u2" },
        select: { name: true },
      });
    });

    it("names nobody for an account with no name, or one that is gone", async () => {
      mockAccess();
      tx.user.findUnique.mockResolvedValueOnce({ name: "" });
      await remove();
      store.set("alert-1", row());
      tx.user.findUnique.mockResolvedValueOnce(null);
      await remove();

      const actors = postDeletedAlertClose.mock.calls.map(([close]) => close.actorName);
      expect(actors).toEqual([null, null]);
    });

    it("sends one for a page carried across a gap in NO_DATA", async () => {
      mockAccess();
      store.set("alert-1", row({ severity: "NO_DATA" }));
      expect(await remove()).toMatchObject({ ok: true, pageCleared: true });
      expect(postDeletedAlertClose).toHaveBeenCalledTimes(1);
    });

    it("sends the close an earlier edit left and no tick has sent yet", async () => {
      mockAccess();
      store.set(
        "alert-1",
        row({
          severity: "UNKNOWN",
          alertedAt: null,
          // The edit's reset cleared it; the edit checked it before leaving the marker.
          pageDeliveredAt: null,
          pendingClose: { reason: "edited", actorUserId: "u1", at: T0.toISOString() },
        }),
      );
      // The edit already discarded the page, so this delete reports none of its own.
      expect(await remove()).toMatchObject({ ok: true, pageCleared: false });
      expect(postDeletedAlertClose).toHaveBeenCalledTimes(1);
    });

    it("sends nothing for a page that never reached Slack, though the page is still cleared", async () => {
      mockAccess();
      // Still retrying when the rule is deleted: the job then stops on alert-deleted,
      // so an [OK] would close an [ALERT] the channel never saw.
      store.set("alert-1", row({ pageDeliveredAt: null }));

      expect(await remove()).toMatchObject({ ok: true, pageCleared: true });
      expect(postDeletedAlertClose).not.toHaveBeenCalled();
      expect(store.has("alert-1")).toBe(false);
      // Read under the lock with the rest of the state it decides from.
      expect(tx.alert.findFirst.mock.calls[0][0].select).toMatchObject({ pageDeliveredAt: true });
    });

    it("sends nothing when no page was open and no close was waiting", async () => {
      mockAccess();
      store.set("alert-1", row({ severity: "OK", alertedAt: null }));
      await remove();
      expect(postDeletedAlertClose).not.toHaveBeenCalled();
      expect(tx.user.findUnique).not.toHaveBeenCalled();
      expect(order).toEqual(["lock", "delete", "commit", "audit"]);
    });

    it("sends nothing for a delete that found no row, or that a non-member asked for", async () => {
      mockAccess();
      tx.alert.deleteMany.mockResolvedValueOnce({ count: 0 });
      await remove();
      mockAccess("VIEWER");
      await remove();
      expect(postDeletedAlertClose).not.toHaveBeenCalled();
    });
  });

  it("still deletes, audits and answers ok when Slack refuses the close", async () => {
    const actual = await vi.importActual<typeof import("@/lib/alerts/post-deleted-close")>(
      "@/lib/alerts/post-deleted-close",
    );
    postDeletedAlertClose.mockImplementationOnce(actual.postDeletedAlertClose);
    slack.resolveAlertChannel.mockResolvedValueOnce({
      ok: true,
      target: { channelId: "C_ALERTS", encryptedBotToken: "enc-token" },
    });
    slack.postMessage.mockRejectedValueOnce(new Error("channel_not_found"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    mockAccess();

    expect(await remove()).toEqual({
      ok: true,
      data: { id: "alert-1", name: "P95 latency" },
      reason: "the rule was replaced by a detector",
      pageCleared: true,
    });

    expect(slack.postMessage).toHaveBeenCalledTimes(1);
    expect(store.has("alert-1")).toBe(false);
    expect(root.auditLog.create).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining("deleted close not sent alert=alert-1 project=p1"),
      expect.any(Error),
    );
    logged.mockRestore();
  });

  it("404s when the row vanishes between the read and the delete", async () => {
    mockAccess();
    tx.alert.deleteMany.mockResolvedValueOnce({ count: 0 });
    expect(await remove()).toEqual({ ok: false, status: 404, error: "Alert not found" });
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });
});
