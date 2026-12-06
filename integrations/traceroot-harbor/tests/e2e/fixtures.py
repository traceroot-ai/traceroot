"""Fixture matrix J1-J10. Every job is produced by a real Harbor run.

Build some or all of them without pytest: ``python -m tests.e2e.fixtures [j1 j3 ...]``
(from the package root, with the HBR_* variables set).
"""

from __future__ import annotations

from .harness import Fixture, make_job

FOUR = [(f"t_{w}", w, "ok") for w in ("alpha", "bravo", "charlie", "delta")]


def j1() -> Fixture:
    return make_job(
        "J1", [("t_hello", "hello", "ok"), ("t_world", "world", "ok"), ("t_seven", "seven", "ok")]
    )


def j1p() -> Fixture:  # second real run of the J1 tasks (R10 pairs it with J1)
    return make_job(
        "J1p", [("t_hello", "hello", "ok"), ("t_world", "world", "ok"), ("t_seven", "seven", "ok")]
    )


def j3() -> Fixture:
    return make_job("J3", FOUR, k=3)


def j3b() -> Fixture:  # two extra samples of one J3 task, bit indexes continue after J3's 12
    return make_job("J3b", FOUR[:1], k=2, start_index=12)


def j4() -> Fixture:
    return make_job(
        "J4",
        [("t_retry", "retry", "ok"), ("t_plain", "plain", "ok")],
        retries=1,
        retry_tasks="retry",
    )


def j4c() -> Fixture:
    """One failed attempt that cost money before failing: job spend exceeds the surviving trials."""
    return make_job(
        "J4c",
        [("t_retry", "retry", "ok"), ("t_plain", "plain", "ok")],
        retries=1,
        retry_tasks="retry",
        fail_cost=0.00005,
    )


def jm() -> Fixture:
    """Two agents in one saved job, no retries (merged from real per-agent Harbor runs)."""
    return make_job(
        "JM",
        [("t_one", "one", "ok", "ScriptedAgent"), ("t_two", "two", "ok", "ScriptedAgentB")],
    )


def jmr() -> Fixture:
    """Two agents, and the first agent's trial had a billed failed attempt."""
    return make_job(
        "JMR",
        [("t_one", "one", "ok", "ScriptedAgent"), ("t_two", "two", "ok", "ScriptedAgentB")],
        retries=1,
        retry_tasks="one",
        fail_cost=0.00005,
    )


def j9p() -> Fixture:
    """Total-only cost on a model that has a list price: the total must still count once."""
    return make_job("J9p", FOUR[:2], shape="A", model="gpt-5-mini")


def j5() -> Fixture:
    return make_job(
        "J5",
        [
            ("t_one", "one", "ok"),
            ("t_zero", "zero", "zero"),
            ("t_miss", "miss", "missing"),
            ("t_err", "err", "timeout"),
            ("t_inv", "inv", "ok"),
        ],
    )


def j6() -> Fixture:
    return make_job("J6", [("t_notraj_a", "na", "ok"), ("t_notraj_b", "nb", "ok")], shape="none")


def j6s() -> Fixture:
    return make_job("J6s", [("t_sub_a", "sa", "ok"), ("t_sub_b", "sb", "ok")], subagent=True)


def j8() -> Fixture:
    return make_job("J8", FOUR, shape="A")


def j9() -> Fixture:
    return make_job("J9", FOUR, shape="B")


def j9b() -> Fixture:
    return make_job("J9b", FOUR, shape="Bres")


def j9c() -> Fixture:
    return make_job("J9c", FOUR, shape="Bexc")


ALL = [j1, j1p, j4c, jm, jmr, j9p, j3, j3b, j4, j5, j6, j6s, j8, j9, j9b, j9c]

if __name__ == "__main__":
    import sys
    import time

    for fn in ALL:
        if len(sys.argv) > 1 and fn.__name__ not in sys.argv[1:]:
            continue
        t = time.time()
        f = fn()
        print(f"{f.name}: {len(f.manifest)} trials in {time.time() - t:.0f}s", flush=True)
