# LangGraph Code Agent

Multi-agent code generator using LangGraph, instrumented with [traceroot](https://traceroot.ai).

Orchestrates 4 agents in a pipeline with automatic retry on failure:

```
Plan → Code → Execute → Summarize (→ retry if failed)
```

## Setup

```bash
cp .env.example .env  # fill in your API keys
```

With `uv` (recommended):
```bash
uv run --no-project --python 3.13 --with-requirements requirements.txt python server.py
```

## Usage

The demo accepts local requests only. It runs up to two graphs at a time and returns HTTP 503 when both slots are busy.
On a shared machine, set the same `CODE_AGENT_TOKEN` in the server and client environments before starting the server.

**Server mode** (default):
```bash
python server.py
```

In a second terminal, send a request when the server has no token configured.

```bash
curl -X POST http://localhost:9999/code \
     -H "Content-Type: application/json" \
     -d '{"query": "2 sum in python"}'
```

If you set `CODE_AGENT_TOKEN`, pass the authorization header through standard input to keep the token out of curl's command line.

```bash
curl -X POST http://localhost:9999/code \
     -H "Content-Type: application/json" \
     -H @- \
     -d '{"query": "2 sum in python"}' <<EOF
Authorization: Bearer $CODE_AGENT_TOKEN
EOF
```
