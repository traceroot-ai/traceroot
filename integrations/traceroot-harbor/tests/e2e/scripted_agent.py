"""Test-only Harbor agent: makes no model call and writes a trajectory with chosen usage.

Loaded by import path (``--agent-import-path scripted_agent:ScriptedAgent``). It exists because a
real provider cannot give controllable costs, forced retries or per-trial coded rewards. Usage numbers
are SCRIPTED, not measured; the real-provider run covers measured usage.
"""

from __future__ import annotations

import fcntl
import json
import re
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, override

from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext


class ApiRateLimitError(Exception):
    """Named like Harbor's retryable error class so the real retry policy applies."""


def _iso(offset: float) -> str:
    return (datetime.now(UTC) + timedelta(seconds=offset)).isoformat().replace("+00:00", "Z")


class ScriptedAgent(BaseAgent):
    @staticmethod
    @override
    def name() -> str:
        return "scripted"

    @override
    def version(self) -> str:
        return "1.0.0"

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        shape: str = "B",
        state_dir: str = "",
        retry_tasks: str = "",
        subagent: str = "",
        fail_cost: str = "",
        model: str = "scripted-model",
        **kwargs: Any,
    ) -> None:
        super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
        self.shape = shape
        # A per-run directory by default: a shared one would carry the counter and the
        # retry markers into the next run and silently skip the retry path.
        self.state_dir = Path(state_dir or tempfile.mkdtemp(prefix="scripted-state-"))
        self.fail_cost = float(fail_cost) if fail_cost else 0.0
        self.model = model
        self.retry_tasks = {t for t in retry_tasks.split(",") if t}
        self.subagent = bool(subagent)

    @override
    async def setup(self, environment: BaseEnvironment) -> None:
        return

    def _next_index(self) -> int:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        with open(self.state_dir / "counter", "a+") as fh:
            fcntl.flock(fh, fcntl.LOCK_EX)
            fh.seek(0)
            n = int(fh.read().strip() or 0)
            fh.seek(0)
            fh.truncate()
            fh.write(str(n + 1))
            return n

    def _maybe_fail_once(self, word: str, context: AgentContext) -> None:
        if word in self.retry_tasks:
            marker = self.state_dir / f"retried-{word}"
            if not marker.exists():
                marker.write_text("1")
                if self.fail_cost:  # the failed attempt was billed before it failed
                    context.cost_usd = self.fail_cost
                    context.n_input_tokens, context.n_output_tokens = 100, 10
                raise ApiRateLimitError("scripted transient failure (first attempt only)")

    def _trajectory(self, word: str, i: int, total: float) -> dict[str, Any]:
        per = total / 3
        scale = {"B": 1.0, "Bres": 0.8, "Bexc": 1.2}.get(self.shape, 1.0)
        step_cost = per * scale
        steps: list[dict[str, Any]] = [
            {
                "step_id": 1,
                "timestamp": _iso(0),
                "source": "user",
                "message": f"Write the word {word} to /app/hello.txt",
            }
        ]
        for k in range(3):
            metrics: dict[str, Any] = {
                "prompt_tokens": 1000 + i,
                "completion_tokens": 100,
                "cached_tokens": 200,
            }
            if self.shape != "A":
                metrics["cost_usd"] = step_cost
            step: dict[str, Any] = {
                "step_id": 2 + k,
                "timestamp": _iso(1 + k),
                "source": "agent",
                "model_name": self.model,
                "message": f"step {k}",
                "metrics": metrics,
            }
            if k == 0:
                step["tool_calls"] = [
                    {
                        "tool_call_id": f"c{k}",
                        "function_name": "write_file",
                        "arguments": {"path": "/app/hello.txt"},
                    }
                ]
                step["observation"] = {"results": [{"source_call_id": f"c{k}", "content": "ok"}]}
                if self.subagent:
                    step["tool_calls"].append(
                        {"tool_call_id": "sub", "function_name": "spawn", "arguments": {}}
                    )
                    step["observation"]["results"].append(
                        {
                            "source_call_id": "sub",
                            "content": "done",
                            "subagent_trajectory_ref": [{"trajectory_id": f"sub-{i}"}],
                        }
                    )
            steps.append(step)
        traj: dict[str, Any] = {
            "schema_version": "ATIF-v1.6",
            "session_id": f"scripted-{i}-{word}",
            "agent": {"name": self.name(), "version": "1.0.0", "model_name": self.model},
            "steps": steps,
            "final_metrics": {
                "total_prompt_tokens": 3 * (1000 + i),
                "total_completion_tokens": 300,
                "total_cached_tokens": 600,
                "total_cost_usd": total,
                "total_steps": 4,
            },
        }
        if self.subagent:
            traj["subagent_trajectories"] = [
                {
                    "schema_version": "ATIF-v1.6",
                    "session_id": f"scripted-{i}-{word}-sub",
                    "trajectory_id": f"sub-{i}",
                    "agent": {"name": "sub", "version": "1", "model_name": self.model},
                    "steps": [
                        {
                            "step_id": 1,
                            "timestamp": _iso(2),
                            "source": "agent",
                            "model_name": self.model,
                            "message": "sub work",
                            "metrics": {"prompt_tokens": 10, "completion_tokens": 5},
                        }
                    ],
                    "final_metrics": {"total_prompt_tokens": 10, "total_completion_tokens": 5},
                }
            ]
        return traj

    @override
    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        match = re.search(r"word (\w+)", instruction)
        word = match.group(1) if match else "hello"
        i = self._next_index()
        self._maybe_fail_once(word, context)
        bit = 2.0 ** -(i + 1)
        await environment.exec(command=f"echo {word} > /app/hello.txt; echo {bit!r} > /app/bit.txt")
        if i >= 20:
            raise ValueError("cost bits are 20 wide: use at most 20 trials per scripted state dir")
        total = 3 * (2**i) * 1e-6  # cost bit channel: 3 * 2^i micro-dollars
        if self.shape != "none":
            (self.logs_dir / "trajectory.json").write_text(
                json.dumps(self._trajectory(word, i, total))
            )
        context.cost_usd = total
        context.n_input_tokens = 3 * (1000 + i)
        context.n_cache_tokens = 600
        context.n_output_tokens = 300
        (self.logs_dir / "scripted.json").write_text(
            json.dumps({"i": i, "bit": bit, "cost": total})
        )


class ScriptedAgentB(ScriptedAgent):
    """A second agent identity, so one saved job can hold two agents."""

    @staticmethod
    @override
    def name() -> str:
        return "scripted-b"
