# Usage log — watch, disable, restore

ClickHouse migration `019_create_usage_log.sql` adds `usage_log`, an append-only record of
every span's ids, and `usage_log_mv`, the materialized view that fills it on every insert
into `spans`. Nothing reads the log until the billing worker's usage ledger is turned on,
but the view runs on the ingest path from the first deploy that carries 019: the chart's
ClickHouse migration job runs on every deploy and no flag gates it, so 019 is applied with
the next deploy of a release that contains it.

Deploy 019 to any environment only from `main`, and never renumber it once an environment
has applied it: goose would then refuse or skip a migration on the next deploy.

## Watch the first deploy that carries 019

Roll 019 out to a lower-traffic deployment first, and give it 24 hours of healthy ingest
there before any other deployment takes it. On each deployment's first deploy that carries
it, watch for the first hours:

1. The ingest error rate and span insert latency: unchanged from the hours before.
2. Parts in the log: a steady count, not a climb toward the "too many parts" limit.

   ```sql
   SELECT count() FROM system.parts WHERE table = 'usage_log' AND active
   ```

3. Spans of the last hour that are missing from the log: 0. During the first hour after the
   deploy it also counts spans stored before the view existed, which were never logged.

   ```sql
   SELECT count()
   FROM
   (
       SELECT DISTINCT project_id, trace_id, span_id
       FROM spans
       WHERE ch_create_time >= now() - INTERVAL 1 HOUR
         AND ch_create_time < now() - INTERVAL 1 MINUTE
   )
   WHERE (project_id, trace_id, span_id) NOT IN (
       SELECT project_id, trace_id, span_id
       FROM usage_log
       WHERE recorded_at >= now() - INTERVAL 2 HOUR
   )
   ```

   Compare ids, not row counts: `ch_create_time` is set before the insert and `recorded_at`
   by ClickHouse during it, so spans stored around the hour can fall on different sides of it.

4. The view's stored statement shows no `DEFINER`:

   ```sql
   SHOW CREATE TABLE usage_log_mv
   ```

Span inserts set `materialized_views_ignore_errors = 1`, so a failing view does not fail
ingest: ClickHouse logs a warning and the span still lands. Spans missing from the log are
the sign of that, and call for the steps below.

## Disable

Run as the ClickHouse admin account, with the deployment owner's approval:

```sql
DROP VIEW IF EXISTS usage_log_mv
```

Spans stop being logged from that moment; ingest is unaffected. Keep `usage_log` itself: it
still holds what was logged, and deleting it would lose that history. Reverting the code or
the image tag does not remove the view, because the chart never runs a migration's Down
section.

Only images that carry migration 019 send `materialized_views_ignore_errors` with their span
inserts. Older pods still running during the first rollout, and any image rolled back to a
tag before 019, insert without it, so while they run a failing view fails their span inserts.
Before rolling the image back past 019, drop the view as above.

## Restore

After a manual `DROP VIEW`, goose still records 019 as applied, so redeploying does not
bring the view back. Restore it with a new migration that runs the same
`CREATE MATERIALIZED VIEW IF NOT EXISTS usage_log_mv ...` statement as 019. Spans inserted
while the view was gone are missing from the log; the usage ledger's daily comparison shows
those hours as differences.
