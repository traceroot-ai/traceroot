# Ollama Tool Agent

ReAct-style agent that runs a local model through [Ollama](https://ollama.com), instrumented with [traceroot](https://traceroot.ai).

Ollama serves an OpenAI-compatible API at `http://localhost:11434/v1`. Point the official `openai` Python SDK at it and traceroot's existing OpenAI integration captures every call: model, messages, tool calls, token counts and latency. No model API key is needed.

## Setup

Install [Ollama](https://ollama.com/download), then pull a model that supports tool calling:

```bash
ollama pull llama3.2
```

```bash
cp .env.example .env  # fill in TRACEROOT_API_KEY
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

Runs three demo queries that exercise tool use:
1. Weather comparison (San Francisco vs Tokyo)
2. Stock price lookup + calculation (NVDA +10%)
3. Time and weather in two cities

Tools: `get_weather`, `get_stock_price`, `calculate`, `get_current_time`

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `OLLAMA_BASE_URL` | `http://localhost:11434/v1` | Change it if Ollama runs on another host or port |
| `OLLAMA_MODEL` | `llama3.2` | Any Ollama model with tool support, such as `qwen3` or `mistral` |

## Notes

- Cost is not shown for local models, since they have no entry in traceroot's pricing table. Messages, tool calls, token counts and latency are still traced.
- Small models sometimes skip a tool or produce malformed tool arguments. If answers look wrong, try a larger model such as `qwen3:8b`.
