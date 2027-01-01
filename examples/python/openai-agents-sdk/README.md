# OpenAI Agents SDK

Multi-tool agent using the OpenAI Agents SDK, instrumented with [traceroot](https://traceroot.ai).

## Setup
```bash
cp .env.example .env  # fill in your API keys
```

With `uv` (recommended):
```bash
uv run --no-project --python 3.13 --with-requirements requirements.txt python main.py
```

## What it does
Runs two demo queries that exercise tool use with the OpenAI Agents SDK.
Tools: `get_weather`, `get_stock_price`, `calculate`, `get_current_time`

