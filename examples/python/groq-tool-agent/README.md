# Groq Tool Agent

ReAct-style agent with Groq tool calling, instrumented with [traceroot](https://traceroot.ai).

## Setup

```bash
cp .env.example .env  # fill in your API keys
pip install -r requirements.txt
```

## Usage

```bash
python main.py
```

## What it does

Runs three demo queries that exercise tool use:
1. Weather comparison (San Francisco vs Tokyo)
2. NVDA stock price and 10% increase calculation
3. Tokyo and New York current time and weather comparison

Tools: `get_weather`, `get_stock_price`, `calculate`, `get_current_time`