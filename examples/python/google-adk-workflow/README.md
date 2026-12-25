# Google ADK Workflow

Fan-out / fan-in graph `Workflow` built with the Google Agent Development Kit (ADK) 2.x, instrumented with [traceroot](https://traceroot.ai).

## Setup

```bash
cp .env.example .env  # fill in your API keys
```

With `uv` (recommended):
```bash
uv run --no-project --python 3.13 --with-requirements requirements.txt python main.py
```

## What it does

Writes a short travel brief for each demo city with Gemini (`gemini-3.8-flash`):

1. `record_city` (function node) stores the city in session state.
2. Three branches run in parallel: `get_weather` (function node), `find_attractions` and `suggest_food` (LLM agents).
3. `gather` (`JoinNode`) waits for all three branches.
4. `write_brief` (LLM agent) turns the joined results into the brief.

With `traceroot>=0.3.0`, `Integration.GOOGLE_ADK` captures ADK 2.x's
`invoke_workflow` / `invoke_node` spans alongside the agent and LLM spans, so
the function nodes, parallel branches, and join all appear in the trace.
