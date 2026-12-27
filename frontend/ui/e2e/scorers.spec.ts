import { test, expect, type APIRequestContext, type BrowserContext } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { createHmac, randomUUID } from "node:crypto";

// This suite is intentionally not skippable. It requires a prepared isolated stack.
for (const name of ["DATABASE_URL", "E2E_BASE_URL", "E2E_REST_URL", "BETTER_AUTH_SECRET"])
  if (!process.env[name]) throw new Error(`Scorers E2E requires ${name}`);
for (const name of ["DATABASE_URL", "E2E_BASE_URL", "E2E_REST_URL"])
  if (!["localhost", "127.0.0.1"].includes(new URL(process.env[name]!).hostname))
    throw new Error("Scorers E2E runs only against loopback test services");

const db = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const userId = `scorer-browser-${suffix}`;
const sessionToken = randomUUID();
const ui = process.env.E2E_BASE_URL!;
const rest = process.env.E2E_REST_URL!;
const criterion = `Tool failure ${suffix}`;
const sdkName = `Decision agreement ${suffix}`;
let context: BrowserContext;
let workspaceId: string;
let projectId: string;
let detectorId: string;
let runId: string;

async function post(request: APIRequestContext, url: string, data: unknown, token = sessionToken) {
  const response = await request.post(url, { data, headers: { authorization: `Bearer ${token}` } });
  expect(
    response.ok(),
    `Fixture POST failed: ${new URL(url).pathname} (${response.status()})`,
  ).toBeTruthy();
  return response.json();
}

test.beforeAll(async ({ browser }) => {
  // Auth bootstrap only. Workspaces, projects, keys, datasets, replay and results
  // then use their real authenticated write APIs rather than inserting read fixtures.
  await db.user.create({
    data: {
      id: userId,
      email: `${suffix}@scorers.invalid`,
      name: "Scorers browser",
      emailVerified: true,
    },
  });
  await db.session.create({
    data: {
      id: randomUUID(),
      token: sessionToken,
      userId,
      expiresAt: new Date(Date.now() + 3600_000),
    },
  });
  context = await browser.newContext({ baseURL: ui });
  const signature = createHmac("sha256", process.env.BETTER_AUTH_SECRET!)
    .update(sessionToken)
    .digest("base64");
  await context.addCookies([
    {
      name: "better-auth.session_token",
      value: encodeURIComponent(`${sessionToken}.${signature}`),
      url: ui,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  const api = context.request;
  const workspace = await post(api, `${rest}/api/v1/public/workspaces`, {
    name: `Scorers E2E ${suffix}`,
  });
  workspaceId = workspace.id;
  const project = await post(api, `${rest}/api/v1/public/projects`, {
    workspace_id: workspaceId,
    name: "Scorer evidence",
  });
  projectId = project.id;
  const key = await post(api, `${ui}/api/projects/${projectId}/api-keys`, {
    name: "Browser SDK reporting",
    scope: "ingest",
  });
  const detector = await post(api, `${rest}/api/v1/public/detectors`, {
    project_id: projectId,
    name: criterion,
    template: "blank",
    prompt: "Identify a failed tool call",
    enabled: false,
    sample_rate: 0,
    enable_rca: false,
  });
  detectorId = detector.id;
  const datasetId = `ds_${suffix}`;
  await post(
    api,
    `${rest}/api/v1/public/datasets`,
    { dataset_id: datasetId, name: `Frozen trace ${suffix}` },
    key.key,
  );
  const version = await post(
    api,
    `${rest}/api/v1/public/datasets/${datasetId}/versions`,
    {
      base_version_id: null,
      label: "reviewed",
      idempotency_key: suffix,
      changes: [
        {
          op: "upsert",
          test_case_id: "partial-case",
          input: {
            trace_id: "recorded-trace",
            spans_jsonl: '{"span_id":"root","trace_id":"recorded-trace"}',
            completeness: "partial",
          },
          expected: true,
        },
      ],
    },
    key.key,
  );
  // Required evidence is partial: this captures a real replay with explicit
  // unavailable outcome, without ever reaching a model or the detector queue.
  const replay = await post(api, `${rest}/api/v1/public/detector-replays`, {
    project_id: projectId,
    detector_id: detectorId,
    dataset_version_id: version.dataset_version_id,
    idempotency_key: suffix,
  });
  expect(replay.status).toBe("completed_with_errors");
  const run = await post(
    api,
    `${rest}/api/v1/public/evaluation-runs`,
    {
      evaluation_name: "Reviewed detector decisions",
      evaluation_key: `scorer-browser-${suffix}`,
      dataset_id: datasetId,
      dataset_version_id: version.dataset_version_id,
      candidate_version: replay.configuration_hash,
      scorers: [
        {
          name: sdkName,
          key: `agreement-${suffix}`,
          version: "1",
          scorer_type: "code",
          language: "python",
          source: "return output == expected",
          required_inputs: ["output", "expected"],
          emitted_metrics: [
            {
              name: "agreement",
              value_type: "boolean",
              direction: "higher_is_better",
              threshold: 1,
            },
          ],
        },
      ],
      metadata: {
        replay_id: replay.replay_id,
        detector_id: detectorId,
        configuration_hash: replay.configuration_hash,
        source_dataset_version_id: version.dataset_version_id,
        grader_version: "1",
      },
    },
    key.key,
  );
  runId = run.evaluation_run_id;
  await post(
    api,
    `${rest}/api/v1/public/evaluation-runs/${runId}/results`,
    {
      test_case_id: "partial-case",
      input: "recorded decision",
      candidate_output: "unavailable",
      status: "not_scored",
      scores: [
        {
          scorer_name: "agreement",
          scorer_version: "1",
          error: "Required trace evidence was unavailable",
        },
      ],
    },
    key.key,
  );
  await post(
    api,
    `${rest}/api/v1/public/evaluation-runs/${runId}/complete`,
    { status: "completed_with_errors" },
    key.key,
  );
});

test.afterAll(async () => {
  if (context && workspaceId) {
    const response = await context.request.delete(
      `${rest}/api/v1/public/workspaces/${workspaceId}?reason=Remove%20isolated%20browser%20fixtures`,
      { headers: { authorization: `Bearer ${sessionToken}` } },
    );
    expect(response.ok(), "Fixture workspace cleanup failed").toBeTruthy();
  }
  await context?.close();
  await db.user.deleteMany({ where: { id: userId } });
  await db.$disconnect();
});

test("inspect SDK and detector evidence through real read-only pages", async ({
  browserName: _browserName,
}, testInfo) => {
  const page = await context.newPage();
  await page.goto(`/projects/${projectId}/scorers`);
  await expect(page.getByRole("heading", { name: "Scorers", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: sdkName, exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: criterion, exact: true })).toBeVisible();
  await page.getByLabel("Scorer source").selectOption("sdk");
  await expect(page.getByRole("link", { name: criterion, exact: true })).toHaveCount(0);
  await page.getByRole("link", { name: sdkName, exact: true }).click();
  await expect(page.getByText("return output == expected", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Results", exact: true }).click();
  await expect(
    page.getByText("Required trace evidence was unavailable", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Open evidence" })).toHaveAttribute(
    "href",
    `/projects/${projectId}/evaluations/${runId}`,
  );
  await expect(
    page.getByRole("button", { name: /new scorer|create scorer|run scorer|try it/i }),
  ).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("scorer-sdk-evidence.png"), fullPage: true });

  await page.goto(`/projects/${projectId}/scorers?source=detector`);
  await page.getByRole("link", { name: criterion, exact: true }).click();
  await expect(page.getByRole("link", { name: "View detector", exact: true })).toHaveAttribute(
    "href",
    `/projects/${projectId}/detectors/${detectorId}`,
  );
  await page.getByRole("tab", { name: "Results", exact: true }).click();
  await expect(page.getByText("Unavailable", { exact: true })).toBeVisible();
  await expect(page.getByText("Passed", { exact: true })).toHaveCount(0);
  await expect(page.getByText("No issue found", { exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "Used by", exact: true }).click();
  await expect(page.locator(`a[href="/projects/${projectId}/evaluations/${runId}"]`)).toBeVisible();
  await page.getByRole("tab", { name: "History", exact: true }).click();
  await expect(page.getByText("captured", { exact: true })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("scorer-detector-history.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("tab", { name: "Definition", exact: true })).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("scorer-mobile.png"), fullPage: true });
  await page.close();
});
