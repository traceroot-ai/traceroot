# Scorer library browser validation

The library is read only. SDK code and the existing detector editor remain the authoring entry points. A detector's `identified` decision is distinct from the agreement score used to evaluate that detector.

The separate `frontend/ui/e2e/scorers.spec.ts` walkthrough uses real catalog APIs. It bootstraps only a test user/session in the isolated database; workspaces, projects, the reporting key, detector, dataset/version, replay and evaluation results are then created through authenticated write APIs. The replay contains intentionally partial evidence, so the expected outcome is unavailable and no model call is needed. The browser fixtures exercise the SDK reporting wire contract; the two-language examples independently test execution with the published SDKs.

Run from a clean checkout/export at the integrated feature SHA, without the developer's `.env`:

```sh
E2E_SCORERS_ISOLATED_STACK=1 \
E2E_SCORERS_RUN_ID=tr-scorers-<run-id> \
E2E_BASE_URL=http://127.0.0.1:<web-port> \
E2E_REST_URL=http://127.0.0.1:<rest-port> \
DATABASE_URL=postgresql://<test-user>:<test-password>@127.0.0.1:<postgres-port>/<test-database> \
BETTER_AUTH_SECRET=<test-only-secret> \
./scripts/test-scorers-e2e.sh
```

Prerequisites are required, not skipped:

- A task-owned isolated Docker compose project, with web, REST and detector-worker images built at that integrated SHA; Postgres, Redis and ClickHouse; migrations complete; test-only settings/credentials; outbound email, analytics and real provider access disabled. Set `DETECTOR_REPLAY_ENABLED=true` in this stack. Do not enable replay on another stack to run this test.
- Each service has `restart: "no"`, the task's `traceroot.run` label and ephemeral loopback ports. Use explicit services and a compose override covering every port/restart rule; never the default development compose project. Do not mount home/credential folders or the Docker socket.
- Node 24, the lockfile's pnpm 10, frozen frontend dependencies and a generated Prisma client. The script installs the lockfile-pinned Chromium browser and executes the separate `test:e2e` script; ordinary Vitest excludes this suite.
- The test database/auth secret must match the web/REST settings. Browser login uses the test-only session bootstrap. No actual user's session/token is read.

The suite fails on a missing service, disabled replay, failed fixture API call or missing evidence link. It checks SDK/detector discovery, source filtering, definition and error inspection, retained replay history, grading evaluation links, absent mutation controls and a 390px viewport. Screenshots and Playwright failure traces remain under the test output directory. Record the integrated SHA, runtime/image versions, assigned ports, migration level, seed outcomes and command exit status with those artifacts.

This driver does not provision or silently replace a running stack. Stack preparation and cleanup belong to the isolated validation job/operator. Its commands run with an allowlisted environment and an isolated home under `~/.cache/traceroot-agents/work/scorers-browser` (override with `E2E_SCORERS_RUN_DIR`); the shared browser cache contains public browser binaries. It reads no actual user's credential files. After the run, stop/remove only that task's containers/network/volumes; leave no host processes running. A passing unit suite, Playwright collection or this document is not an executed browser pass.
