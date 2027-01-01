# MCP Client and Server

An agent calling tools on an MCP server over stdio, instrumented with [traceroot](https://traceroot.ai) in both processes. No model API key is needed.

## Setup

```bash
cp .env.example .env  # fill in your traceroot API key
pip install -r requirements.txt
```

## Usage

```bash
python main.py
```

## What it does

`main.py` starts `server.py` as an MCP server and calls its tools:
1. `get_forecast` for San Francisco and Tokyo
2. `get_alerts`, which fails, to show an error result

Each call is a tool span holding the arguments and the result. The server's `lookup_forecast` span nests under the call that ran it, in the same trace.
