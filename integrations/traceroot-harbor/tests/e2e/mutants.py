"""Test-package mutants: wrap the importer in-process. NOT product flags.

usage: python mutants.py M1|M2|M3|M4|M5|M6 <traceroot-harbor args...>
Env HBR_MUTANT_OUT: file receiving a JSON record of what was mutated.
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any

from traceroot_harbor import cli, upload
from traceroot_harbor import plan as plan_mod
from traceroot_harbor.client import Client

OUT = os.environ.get("HBR_MUTANT_OUT")


def _record(**kw: Any) -> None:
    if OUT:
        with open(OUT, "a") as fh:
            fh.write(json.dumps(kw) + "\n")


def m1() -> None:  # drop the repetition suffix: all samples of a task share one key
    orig = plan_mod.build_plan

    def build(job: Any) -> Any:
        p = orig(job)
        for part in p.partitions:
            for t in part.trials:
                t.result_key = t.case_id
        return p

    cli.build_plan = build


def m2() -> None:  # withhold one trial's trace
    orig = Client.post_traces
    state = {"n": 0}

    def post(self: Client, payload: bytes) -> Any:
        state["n"] += 1
        if state["n"] == 1:
            _record(mutant="M2", withheld_post=1)
            return {"skipped": True}
        return orig(self, payload)

    Client.post_traces = post  # type: ignore[method-assign]


def m3() -> None:  # un-normalized converter output: root keeps its total, no aggregate marker
    orig = upload.build_trace

    def build(trial: Any) -> Any:
        b = orig(trial)
        for rs in b.request.resource_spans:
            for ss in rs.scope_spans:
                for s in ss.spans:
                    if s.parent_span_id:
                        continue
                    keep = [a for a in s.attributes if a.key != "gen_ai.operation.name"]
                    rep = [a for a in keep if a.key == "harbor.reported_cost_total"]
                    del s.attributes[:]
                    s.attributes.extend(keep)
                    if rep:
                        a = s.attributes.add()
                        a.key = "llm.cost.total"
                        a.value.double_value = rep[0].value.double_value
        return b

    upload.build_trace = build


def m4() -> None:  # skip one result upload
    orig = Client.upsert_result
    state = {"n": 0}

    def up(self: Client, run_id: str, body: dict[str, Any]) -> Any:
        state["n"] += 1
        if state["n"] == 1:
            _record(mutant="M4", skipped=body["test_case_id"])
            return {"evaluation_result_id": "skipped"}
        return orig(self, run_id, body)

    Client.upsert_result = up  # type: ignore[method-assign]


def m5() -> None:  # swap the complete score lists of two trials whose bit values differ
    orig = plan_mod.build_plan

    def build(job: Any) -> Any:
        p = orig(job)
        trials = p.partitions[0].trials
        a, b = trials[0], trials[1]
        a.scores, b.scores = b.scores, a.scores
        _record(
            mutant="M5",
            swapped=[a.trial.uuid, b.trial.uuid],
        )
        return p

    cli.build_plan = build


def m6() -> None:  # drop the explicit zero on LLM spans, so a list price is derived on top
    orig = upload.build_trace

    def build(trial: Any) -> Any:
        b = orig(trial)
        for rs in b.request.resource_spans:
            for ss in rs.scope_spans:
                for s in ss.spans:
                    keep = [
                        a
                        for a in s.attributes
                        if not (a.key == "llm.cost.total" and a.value.double_value == 0.0)
                    ]
                    del s.attributes[:]
                    s.attributes.extend(keep)
        return b

    upload.build_trace = build


MUT = {"M6": m6, "M1": m1, "M2": m2, "M3": m3, "M4": m4, "M5": m5}

if __name__ == "__main__":
    MUT[sys.argv[1]]()
    sys.exit(cli.main(sys.argv[2:]))
