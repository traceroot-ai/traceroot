# LangGraph Grounded Retrieval & Verification Agent

Retrieval-and-verification agent built with [LangGraph](https://langchain-ai.github.io/langgraph/) and instrumented with [traceroot](https://traceroot.ai).

Demonstrates tracing and offline evaluation for a self-correcting grounding loop:

```text
Retrieve -> Draft -> Verify (retry Draft if any numeric claim is ungrounded)
```

> **Note:** Any numeric token in the model response that does not match a retrieved numeric value within the verifier tolerance (including calendar years like `2025`) triggers a regeneration pass with feedback. If `max_retries` is exhausted, the latest draft is returned with `verified=False`.

## Setup

```bash
cp .env.example .env  # add your OPENAI_API_KEY (and optional TRACEROOT_API_KEY)
```

With `uv` (recommended):
```bash
uv run --no-project --python 3.13 --with-requirements requirements.txt python main.py
```

## Offline Tests

Run unit tests for entity resolution and deterministic grounding without external API keys:
```bash
uv run --no-project --python 3.13 --with-requirements requirements.txt pytest test_agent.py
```
