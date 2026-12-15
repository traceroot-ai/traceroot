# Usage log — roll back, disable, restore, reconcile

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

## Usage ledger

`USAGE_LEDGER_ENABLED=true` turns on the billing worker's usage ledger, in shadow; any other
value, or none, leaves it off. After every workspace is billed, it freezes each closed hour
of the log into Postgres `usage_hours`, and once a day compares each closed UTC day with
metering, from the first that starts a full day after the freeze began. It never changes a
bill.

The freeze starts at the hour of its first run and freezes at most 24 hours per run, so
after time off it catches up over several runs. It never freezes an hour older than 61 days,
the log's 62-day TTL less one day: it logs `not freezing ...: older than the usage log
keeps` instead, and the cursor in `usage_hours_cursor` needs an operator.

## Reconcile a day's difference

Once a day the worker logs one line per workspace for each closed UTC day, leaving out
workspaces with no project that billing counts:

```
[UsageLedger] daily day=2026-12-02 workspace=<id> traces.user=12/11/+1 ... spans.agent=3/3/0 repeats=1/0 (ledger/live/diff; repeats traces/spans)
```

Each `meter.source` field is the ledger (the day's frozen hours), metering's side over the
same day and their difference. Metering's side is the stored rows (by `ch_create_time`, for
the projects billing counts) plus the usage that trace deletions removed from them: the
`deleted_usage_hours` records applied for the day's hours, which billing adds back too.

`repeats` sums, over the day's hours, the ids an hour counted although the log also holds
them from before that hour's 24 h lookback: ids that came back after more than 24 h, which
the ledger counts again. It follows the freeze's hourly rule exactly, and looks for earlier
sightings over the 61 days before the day.

The day ends with a tally of its workspaces:

```
[UsageLedger] daily day=2026-12-02 done: 40 compared, 1 failed, 3 with a difference (workspaces)
```

Each failed workspace also has a `comparison failed` line and no comparison for that day.
A day is logged only once all its reads have finished: if the time budget runs out first,
or the repeats or ledger read fails, the worker logs `not compared` and reads the day again
on its next run.

The freeze leaves out the usage of projects Postgres no longer has, since nobody is billed
for it, and logs each hour where it did:

```
[UsageLedger] froze 2026-12-02T10:00:00.000Z without traces=3 spans=40 of 1 project(s) that Postgres no longer has
```

A deleted workspace explains it; anything else is usage attributed to the wrong project,
and a bug to investigate.

Nothing sorts a difference into a category automatically. List the ids behind it, one
project and day at a time, as the ClickHouse admin:

```sql
WITH
    '<project_id>' AS p,
    toDateTime('<YYYY-MM-DD> 00:00:00', 'UTC') AS d
SELECT span_id, ledger, live, logged, stored_at
FROM
(
    -- The ledger: was the id new in one of the day's hours (none in the 24 h before it)?
    SELECT
        span_id,
        arraySort(groupArray(recorded_at)) AS logged,
        arrayExists(
            h -> h >= d AND NOT arrayExists(t -> t >= h - INTERVAL 24 HOUR AND t < h, logged),
            arrayMap(t -> toStartOfHour(t), logged)
        ) AS ledger
    FROM usage_log
    WHERE project_id = p
      AND recorded_at >= d - INTERVAL 1 DAY
      AND recorded_at < d + INTERVAL 1 DAY
    GROUP BY span_id
) AS l
FULL OUTER JOIN
(
    -- Metering: is a stored row stamped in the day, and when was the id last stored?
    SELECT
        span_id,
        countIf(ch_create_time >= d AND ch_create_time < d + INTERVAL 1 DAY) > 0 AS live,
        max(ch_create_time) AS stored_at
    FROM spans
    WHERE project_id = p
      AND (
          (ch_create_time >= d AND ch_create_time < d + INTERVAL 1 DAY)
          OR span_id IN (
              SELECT span_id FROM usage_log
              WHERE project_id = p AND recorded_at >= d AND recorded_at < d + INTERVAL 1 DAY
          )
      )
    GROUP BY span_id
) AS s USING (span_id)
WHERE coalesce(ledger, 0) != coalesce(live, 0)
ORDER BY span_id
SETTINGS join_use_nulls = 1
```

For a trace difference, write `trace_id` for `span_id` throughout and read `traces` instead
of `spans`. The query shows whether each side has an id, not how many times it counts it, and
does not read `deleted_usage_hours`. Known categories, and how each shows:

- **Trace rows with no spans** (traces only): the ledger takes trace ids from spans, so a
  trace row whose spans never arrived is counted by metering alone: `ledger` is null,
  `logged` is empty.
- **The view was dropped**: spans stored while `usage_log_mv` was gone are counted by
  metering alone: `ledger` is null, `logged` is empty, `live = 1`.
- **Deletes**: the retention sweep removes stored rows without a record, and the log still
  holds them: `ledger = 1` and `stored_at` is null. It never deletes a row younger than 30
  days, so it reaches the daily line only for a day compared that late; the query shows it
  for any day the sweep has reached. A delete-by-user shows the same way in the query, which
  reads only stored rows, but its applied records count on metering's side, so it adds no
  difference to the daily line, apart from the next three cases.
- **Deleted-usage records not applied yet**: a delete-by-user had removed the rows when the day
  was compared, but its records were still `pending`, so metering's side counted neither.
  The difference clears once the records are `applied`, but a compared day is never logged
  again. To check it by hand, run the query above for the project and day: the deleted ids
  show `ledger = 1` with `stored_at` null. Then, in Postgres, the project's
  `deleted_usage_hours` records for the day's hours are `applied`, and their quantities add
  up to the difference. Their `applied_time` is after the day's `done` line, or just before
  it when the deletion finished while the day was being compared.
- **Data sent during a deletion**: a delete-by-user records the rows it finds when it counts
  them. An id first stored after that count, while the deletion runs, is deleted without a
  record: `ledger = 1` with `stored_at` null, and the difference stays. An id resent after
  the count, while its new row is stored, counts on metering's side twice, by its record and
  by that row, so metering's side is one higher. The query does not list that id, since both
  sides have it.
- **A deletion across midnight**: a deleted-usage record counts each id at the hour of its
  newest stored row, while the ledger counts it at the hour it was first logged. When the
  two fall on different days, such as a span resent after midnight or a trace whose spans
  run past it, metering's side has the id on the later day and the ledger on the earlier
  one. The two days show opposite differences of one, which cancel.
- **A resend across midnight**: a span logged just before midnight and resent just after
  is counted by the ledger on the first day, while the stored copy that survives carries the
  second day's `ch_create_time`. The first day shows `ledger = 1` with `stored_at` the next
  day; the next day shows `ledger = 0, live = 1` with a `logged` time just before midnight.
  The two cancel.
- **Repeats after more than 24 h**: the ledger counts an id again when it comes back after
  a 24 h gap, and so do stored rows that day, since the resent row carries the new
  `ch_create_time`. So a repeat seldom shows as a difference on its own day. It raises the
  ledger's period total above metering's, which is what `repeats` on the daily line measures.
- **Cross-project duplicates**: the ledger counts an id once per project, metering once per
  workspace. The per-project query above does not show these; list them across all of
  the workspace's projects, whose ids are in Postgres (`SELECT id FROM projects WHERE
  workspace_id = '<workspace_id>'`):

  ```sql
  WITH toDateTime('<YYYY-MM-DD> 00:00:00', 'UTC') AS d
  SELECT span_id, groupUniqArray(project_id) AS projects
  FROM usage_log
  WHERE project_id IN ('<project_id>', '<project_id>', ...)
    AND recorded_at >= d AND recorded_at < d + INTERVAL 1 DAY
  GROUP BY span_id
  HAVING length(projects) > 1
  ORDER BY span_id
  ```

A difference that fits none of these is a bug: record the ids before the log's 62-day
TTL drops them.
