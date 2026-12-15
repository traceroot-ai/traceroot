# Usage log — roll back, disable, restore

ClickHouse migration `019_create_usage_log.sql` adds `usage_log`, an append-only record of
every span's ids, and `usage_log_mv`, the materialized view that fills it on every insert
into `spans`. Nothing reads the log until the billing worker's usage ledger is turned on,
but the view runs on the ingest path from the first deploy that carries 019: the chart's
ClickHouse migration job runs on every deploy and no flag gates it, so 019 is applied with
the next deploy of a release that contains it.

Span inserts set `materialized_views_ignore_errors = 1`, so a failing view does not fail
ingest: ClickHouse logs a warning and the span still lands. Spans missing from the log are
the sign of that. Never renumber 019 once an environment has applied it: goose would then
refuse or skip a migration on the next deploy.

## Roll back past 019

Drop the view first, as in Disable below, then roll back.

Only images that carry migration 019 send `materialized_views_ignore_errors` with their span
inserts. Any image from before 019 inserts without it, so while it runs, a failing view
fails its span inserts. Reverting the code or the image tag does not remove the view: the
migration job only runs goose `up`, never a migration's Down section, and goose keeps 019
recorded as applied. This holds for any move from a build that carries 019 to one that does
not, such as a branch build replaced by a `main` build from before 019 merged, and for older
pods still running during 019's first rollout.

## Disable

Run as the ClickHouse admin account, with the deployment owner's approval:

```sql
DROP VIEW IF EXISTS usage_log_mv
```

Spans stop being logged from that moment; ingest is unaffected. Keep `usage_log` itself: it
still holds what was logged, and deleting it would lose that history.

## Restore

After a manual `DROP VIEW`, goose still records 019 as applied, so redeploying does not
bring the view back. On one deployment, the ClickHouse admin can run 019's
`CREATE MATERIALIZED VIEW IF NOT EXISTS usage_log_mv ...` statement by hand. To bring it
back on every deployment, add a new migration that runs the same statement. Spans inserted
while the view was gone stay missing from the log. Then check:

1. The view's stored statement shows no `DEFINER`:

   ```sql
   SHOW CREATE TABLE usage_log_mv
   ```

2. Spans of the last hour that are missing from the log: 0, once the view has run for an
   hour. Compare ids, not row counts: `ch_create_time` is set before the insert and
   `recorded_at` by ClickHouse during it, so spans stored around the hour can fall on
   different sides of it.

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
