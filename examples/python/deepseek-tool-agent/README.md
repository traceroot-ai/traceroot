# DeepSeek Tool Agent

ReAct-style agent that calls [DeepSeek](https://www.deepseek.com/) models using the official `openai` Python SDK, instrumented with [traceroot](https://traceroot.ai).

DeepSeek's API is OpenAI-wire-compatible — point the SDK at `https://api.deepseek.com`, pick `deepseek-flash` (fast, general-purpose) or `deepseek-v4-pro` (hard reasoning), and traceroot's existing OpenAI integration captures the calls automatically.

## Setup

```bash
cp .env.example .env  # fill in DEEPSEEK_API_KEY and TRACEROOT_API_KEY
```

With `uv` (recommended):
```bash
uv run --no-project --python 3.13 --with-requirements requirements.txt python main.py
```

Or with pip:
```bash
pip install -r requirements.txt
python main.py
```

## What it does

Runs two demo queries that exercise tool use:
1. Weather comparison (San Francisco vs Tokyo)
2. Stock price lookup + calculation (NVDA +10%)

Tools: `get_weather`, `get_stock_price`, `calculate`, `get_current_time`

## Models

| Model | Notes |
|---|---|
| `deepseek-flash` (default) | Fast general-purpose model — supports tool calling, used by this demo |
| `deepseek-v4-pro` | Heavier reasoning model — use for hard reasoning; thinking mode stays off in this demo |

Thinking mode is disabled (`extra_body={"thinking": {"type": "disabled"}}`). The old V3/R1 model names were retired by DeepSeek on 2026-07-24 — use `deepseek-flash` / `deepseek-v4-pro` instead.

Switch the default by passing `model=` to `ReActAgent(...)`.

## Notes

DeepSeek's API has occasional rate-limit and availability issues. Errors mid-demo are usually upstream — check [status.deepseek.com](https://status.deepseek.com) before opening an issue against this repo.
