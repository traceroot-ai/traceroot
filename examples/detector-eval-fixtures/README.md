# Synthetic detector review fixture

`reviewed-dataset.json` is the independently labeled source dataset. Its trace
snapshots are synthetic recorded observations. Labels live in `expected`; they
are never part of a detector input. The fixture includes a partial-evidence case
and an unlabeled case to show how coverage differs from judgment accuracy.

`retained-replay.json` contains deliberately mixed detector decisions: one each
of true positive, false positive, false negative and true negative, followed by
unavailable, errored and unlabeled examples. These are retained **example
outputs**, not outputs from an executed provider or an accuracy benchmark.

`expected-summary.json` states the independent expected arithmetic: precision,
recall and agreement are 1/2; labeled coverage is 4/6. Both language examples use
the same input/output files and compare against these expectations. Reordering
cases does not change the join: stable `test_case_id` is required.

For a real benchmark, freeze a reviewed trace dataset, separate tuning examples
from held-out evaluation cases, and investigate false positives/negatives. A
complete recorded trace does not establish that external state was captured.
