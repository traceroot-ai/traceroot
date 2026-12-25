<div align="center">
  <a href="https://traceroot.ai/?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=github-navigation&amp;utm_content=readme-logo-en">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="frontend/ui/public/images/traceroot_logo_dark.png">
      <source media="(prefers-color-scheme: light)" srcset="frontend/ui/public/images/traceroot_logo_light.png">
      <img src="frontend/ui/public/images/traceroot_logo_light.png" alt="traceroot Logo" width="560">
    </picture>
  </a>

traceroot: the open-source platform that continuously improves your ai agents.

  [![Y Combinator][y-combinator-image]][y-combinator-url]
  [![License][license-image]][license-url]
  [![built with traceroot](docs/images/badges/built-with-traceroot.svg)](#badges)
  [![X (Twitter)][twitter-image]][twitter-url]
  [![Discord][discord-image]][discord-url]
  [![Documentation][docs-image]][docs-url]
  [![PyPI SDK Downloads][pypi-sdk-downloads-image]][pypi-sdk-downloads-url]
  [![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-5562EA)](https://deepwiki.com/traceroot-ai/traceroot)

  <p>
    <a href="https://traceroot.ai/?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=github-navigation&amp;utm_content=readme-website-en">Website</a> ·
    <a href="https://app.traceroot.ai">Cloud</a> ·
    <a href="https://traceroot.ai/docs/getting-started/introduction?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=github-navigation&amp;utm_content=readme-docs-en">Documentation</a> ·
    <a href="https://discord.gg/TM2m3CtKuC">Community</a>
  </p>
</div>

<p align="center">
  <a href="./README.md"><img alt="README in English" src="https://img.shields.io/badge/English-f8f8f8"></a>
  <a href="./README.zh.md"><img alt="简体中文版自述文件" src="https://img.shields.io/badge/简体中文-f8f8f8"></a>
  <a href="./README.ko.md"><img alt="한국어 README" src="https://img.shields.io/badge/한국어-f8f8f8"></a>
</p>

<p align="center">⭐ Help us reach more developers and grow the traceroot community. Star this repo!</p>

## traceroot

Open source Braintrust alternative. Find the patterns in your agent's production issues. Ship verified fixes with your coding agent.

https://github.com/user-attachments/assets/e61e1906-ff03-4440-83b4-fe73928a54aa

## Core Features

### Turn production failures into tested improvements

Trace production runs, use detectors to evaluate behavior, and surface recurring patterns as improvement signals. Your coding agent uses the traceroot CLI to investigate those signals and make local changes, then verifies them with offline evals. After you ship, new production traces feed the next round of detection, signals, and verification—closing a continuous improvement loop.

| Step | Description |
| ---- | ----------- |
| **[Trace](https://traceroot.ai/docs/tracing/get-started)** | See each model call, tool call, and response, with inputs, outputs, latency, and cost. |
| **[Detect](https://traceroot.ai/docs/detectors/introduction)** | Define what good behavior looks like. Automatically flag production runs that miss the mark. |
| **[Signals](https://traceroot.ai/docs/signals/introduction)** | Cluster judge outputs into signals. A background coding agent investigates traces and connected GitHub code in a sandbox to suggest fixes. |
| **[Verify](https://traceroot.ai/docs/evals/get-started)** | Run evals against your datasets and compare versions to measure improvements and catch regressions. |

## ⭐ Star the Repository

If you like what we’re building, give traceroot a star ⭐ to help more developers discover it.

<p align="center">
  <a href="https://github.com/traceroot-ai/traceroot">
    <img src="docs/images/github-star-demo.gif" alt="How to star the traceroot repository on GitHub" width="100%">
  </a>
</p>

## Setting up traceroot

Send your first trace to [traceroot Cloud](https://app.traceroot.ai) or your own [traceroot instance](#getting-started-with-traceroot): run one command and let your coding agent add the instrumentation, or configure an SDK manually.

### With your coding agent

<a id="cli-quickstart"></a>

Run this from the root of the repository you want to trace:

```bash
npx -y traceroot-cli@latest setup
```

Works with Claude Code, Codex, Cursor, OpenCode, Pi, Antigravity, and more.

The [traceroot CLI](https://github.com/traceroot-ai/traceroot-cli#readme) signs you in through your browser (where you can create a free account), writes a project API key into your application's env file, has Claude Code or Codex add the SDK, and waits for your first trace. It needs Node.js 20.12 or later.

- Using another coding agent? Setup can write the change out as a task for it to run.
- Self-hosting? Point setup at your instance with `--host` (the API origin) and `--auth-host` (the web app origin).

See the [setup guide](https://traceroot.ai/docs/tracing/get-started) for each step, self-hosting, and troubleshooting.

Once traces are flowing, your coding agent can read them through the [MCP server](https://traceroot.ai/docs/mcp/get-started) or the [CLI](https://traceroot.ai/docs/cli/get-started).

### Manually with an SDK

Prefer to configure instrumentation yourself? Use the **[Python SDK](https://github.com/traceroot-ai/traceroot-py#readme)** or **[TypeScript SDK](https://github.com/traceroot-ai/traceroot-ts#readme)**. The example below sends one traced model call from a TypeScript application.

<details>
<summary>Run a minimal TypeScript example</summary>

You need Node.js and npm, a traceroot project API key, and an OpenAI API key. For self-hosting, replace the host URL below with your instance's API origin (for example `http://localhost:8000`).

**1. Install the SDK** in your TypeScript project:

```sh
npm install @traceroot-ai/traceroot openai
```

**2. Set your API keys:**

```bash
export TRACEROOT_API_KEY="your-project-api-key"
export TRACEROOT_HOST_URL="https://app.traceroot.ai"
export OPENAI_API_KEY="your-openai-api-key"
```

**3. Trace an agent call.** Save this as `example.ts`:

```typescript
import OpenAI from 'openai';
import { TraceRoot, observe } from '@traceroot-ai/traceroot';

TraceRoot.initialize({ instrumentModules: { openAI: OpenAI } });
const openai = new OpenAI();

const myAgent = observe({ name: 'my_agent', type: 'agent' }, async (query: string) => {
  const response = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: query }],
  });
  return response.choices[0].message.content;
});

async function main() {
  try {
    await myAgent("What's the weather in SF?");
  } finally {
    await TraceRoot.shutdown();
  }
}

main().catch(console.error);
```

**4. Run it** with `npx tsx example.ts`, then open your project's **Traces** page to inspect the agent run. This example makes one OpenAI API call.

</details>

## Getting Started With traceroot

### traceroot Cloud

[Create an account](https://app.traceroot.ai) to get started without running the platform yourself.

### Self-Hosting

With Git, Docker Compose, and Make installed, run locally:

```bash
git clone https://github.com/traceroot-ai/traceroot.git
cd traceroot
cp .env.example .env
make prod-lite
```

`make prod-lite` generates your own credentials in `.env`; keep a backup of that file. Upgrading an existing install is covered in the guide below.

Open [localhost:3000](http://localhost:3000). See the [self-hosting guide](https://traceroot.ai/docs/developer/self-hosting) for configuration and deployment details.

For production, deploy on Kubernetes with the [Helm chart](https://github.com/traceroot-ai/traceroot-k8s), or on AWS with the [Terraform module](https://github.com/traceroot-ai/traceroot-terraform-aws), which provisions the infrastructure and installs the chart.

## Integrations

### Native SDKs

| Language | Repository |
| -------- | ---------- |
| Python | [traceroot-py](https://github.com/traceroot-ai/traceroot-py) |
| TypeScript | [traceroot-ts](https://github.com/traceroot-ai/traceroot-ts) |

<details open>
<summary>Supported frameworks, model providers and coding agents</summary>

### Agent Frameworks

| Integration | Supports | Description |
| ----------- | -------- | ----------- |
| [Agno](https://traceroot.ai/docs/integrations/agno) | Python | Automated instrumentation of agent runs, tool calls, and multi-step reasoning. |
| [AutoGen](https://traceroot.ai/docs/integrations/autogen) | Python | Automated instrumentation of multi-agent conversations, agent loops, and tool calls. |
| [Claude Agent SDK](https://traceroot.ai/docs/integrations/claude-agent-sdk) | Python, JS/TS | Automated instrumentation of agent invocations, subagent delegations, tool calls, and token usage. |
| [CrewAI](https://traceroot.ai/docs/integrations/crewai) | Python | Automated instrumentation of multi-agent collaborative workflows and task executions. |
| [DSPy](https://traceroot.ai/docs/integrations/dspy) | Python | Automated instrumentation of module executions, signature predictions, and underlying LLM calls. |
| [Google ADK](https://traceroot.ai/docs/integrations/google-adk) | Python | Automated instrumentation of agent runs, tool executions, and the multi-turn agent loop. |
| [LangChain & LangGraph](https://traceroot.ai/docs/integrations/langchain) | Python, JS/TS | Automated instrumentation by passing callback handler to LangChain application. |
| [LangChain DeepAgents](https://traceroot.ai/docs/integrations/langchain-deepagents) | Python, JS/TS | Automated instrumentation by passing callback handler to DeepAgents pipeline. |
| [LlamaIndex](https://traceroot.ai/docs/integrations/llamaindex) | Python | Automated instrumentation of RAG pipelines, document ingestion, retrieval, and LLM synthesis. |
| [Microsoft Agent Framework](https://traceroot.ai/docs/integrations/microsoft-agent-framework) | Python | Automated instrumentation of agent runs, model calls, and tool executions via Agent Framework's built-in OpenTelemetry emission. |
| [Mastra](https://traceroot.ai/docs/integrations/mastra) | JS/TS | Automated instrumentation via the traceroot OTLP exporter. |
| [OpenAI Agents SDK](https://traceroot.ai/docs/integrations/openai-agents-sdk) | Python, JS/TS | Automated instrumentation of agent runs, tool executions, and handoff transitions. |
| [pi SDK](https://traceroot.ai/docs/integrations/pi) | JS/TS | Automated instrumentation of embedded pi coding-agent sessions: agent runs, LLM calls, tool executions, and token usage. |
| [Pydantic AI](https://traceroot.ai/docs/integrations/pydantic-ai) | Python | Automated instrumentation of agent runs, LLM calls, and tool invocations via pydantic-ai's native OpenTelemetry support. |
| [Vercel AI SDK](https://traceroot.ai/docs/integrations/vercel-ai) | JS/TS | Native OpenTelemetry tracing — no `instrumentModules` config required. AI SDK 7 needs `@ai-sdk/otel`; AI SDK 6 (legacy) uses `experimental_telemetry`. |

### Model Providers

| Integration | Supports | Description |
| ----------- | -------- | ----------- |
| [Anthropic](https://traceroot.ai/docs/integrations/anthropic) | Python, JS/TS | Automated instrumentation of the Messages API. |
| [Google Gemini](https://traceroot.ai/docs/integrations/gemini) | Python | Automated instrumentation via the Google GenAI SDK. |
| [Mistral](https://traceroot.ai/docs/integrations/mistral) | Python | Automated instrumentation of Mistral chat completions, tool calls, and streaming responses. |
| [OpenAI](https://traceroot.ai/docs/integrations/openai) | Python, JS/TS | Automated instrumentation of Chat Completions and Responses API. |
| [OpenRouter](https://traceroot.ai/docs/integrations/openrouter) | Python, JS/TS | OpenAI-compatible tracing via the OpenAI SDK base URL; see the [Python](./examples/python/openrouter-tool-agent) and [TypeScript](./examples/typescript/openrouter) examples. |

### Coding Agents

| Integration | Supports | Description |
| ----------- | -------- | ----------- |
| [Claude Code](https://traceroot.ai/docs/integrations/claude-code) | Plugin | Trace Claude Code requests, tool calls, sub-agents, and token usage with the traceroot plugin. |
| [Codex](https://traceroot.ai/docs/integrations/codex) | Plugin | Trace Codex turns, tool calls, sub-agents, and token usage live with the traceroot plugin. |
| [pi CLI](https://traceroot.ai/docs/integrations/pi-cli) | Extension | Trace interactive pi CLI sessions, turns, tool calls, and token usage with the traceroot extension. |

</details>

> Don't see your framework or provider? [Request an integration](https://github.com/traceroot-ai/traceroot/issues).

## MCP Server

traceroot ships a [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server, so assistants such as Claude and Cursor can read your traceroot data while you talk to them. Its source is in [`frontend/mcp`](frontend/mcp).

- **Tools:** 25 tools that list and read traces, sessions, findings, detectors, alerts, dashboards and datasets, read single evaluation runs, run read-only SQL against one project, and send feedback to the traceroot team. Your project data is read-only.
- **Hosted:** connect to `https://mcp.traceroot.ai/mcp` (Streamable HTTP). Sign in with OAuth and pick the project the assistant may read; no API key needed.
- **Self-hosted:** build it with [`docker/Dockerfile.mcp`](docker/Dockerfile.mcp) and run it next to your traceroot instance.

See the [MCP server guide](https://traceroot.ai/docs/mcp/get-started) for client setup.

## Security & Privacy

Your data security and privacy are our top priorities. Learn more in our [Security and Privacy](SECURITY.md) documentation.

## Community

Special thanks to [pi-mono](https://github.com/badlogic/pi-mono), which powers our agent runtime.

**Contributing** 🤝: Help with code, documentation, integrations, or runnable examples. Start with the [contribution guide](CONTRIBUTING.md) and [unassigned beginner issues that do not need approval](https://github.com/traceroot-ai/traceroot/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22%20-label%3A%22needs%20approval%22%20no%3Aassignee).

**Support** 💬: If you need any type of support, we're typically most responsive on our [Discord channel](https://discord.gg/TM2m3CtKuC), but feel free to email us `founders@traceroot.ai` too!

<a id="readme-badge"></a>

## Badges

To add the badge to your project’s README, copy the Markdown or HTML below.

[![built with traceroot](docs/images/badges/built-with-traceroot.svg)](https://traceroot.ai/)

**Markdown**

```markdown
[![built with traceroot](https://raw.githubusercontent.com/traceroot-ai/traceroot/main/docs/images/badges/built-with-traceroot.svg)](https://traceroot.ai/)
```

**HTML**

```html
<a href="https://traceroot.ai/"><img src="https://raw.githubusercontent.com/traceroot-ai/traceroot/main/docs/images/badges/built-with-traceroot.svg" alt="built with traceroot"></a>
```

## License

traceroot uses [Apache 2.0](LICENSE) for code outside directories named `ee`. Those directories are covered by the [Enterprise License](ee/LICENSE).

## Star History

<p align="center">
<a href="https://star-history.com/#traceroot-ai/traceroot&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=traceroot-ai/traceroot&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=traceroot-ai/traceroot&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=traceroot-ai/traceroot&type=Date" style="border-radius: 15px;" />
 </picture>
</a>
</p>

## Contributors

<p align="center">
<a href="https://github.com/traceroot-ai/traceroot/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=traceroot-ai/traceroot" alt="traceroot contributors" />
</a>
</p>

<br>

<p align="center">⭐ <b>Star us on GitHub</b> to support traceroot!</p>

<!-- Links -->
[discord-image]: https://img.shields.io/discord/1395844148568920114?logo=discord&labelColor=%235462eb&logoColor=%23f5f5f5&color=%235462eb
[discord-url]: https://discord.gg/TM2m3CtKuC
[license-image]: https://img.shields.io/badge/License-Apache%202.0-blue.svg
[license-url]: https://opensource.org/licenses/Apache-2.0
[docs-image]: https://img.shields.io/badge/docs-traceroot.ai-0dbf43
[docs-url]: https://traceroot.ai/docs
[pypi-sdk-downloads-image]: https://static.pepy.tech/badge/traceroot
[pypi-sdk-downloads-url]: https://pypi.python.org/pypi/traceroot
[y-combinator-image]: https://img.shields.io/badge/Combinator-S25-orange?logo=ycombinator&labelColor=white
[y-combinator-url]: https://www.ycombinator.com/companies/traceroot-ai
[twitter-image]: https://img.shields.io/twitter/follow/TraceRootAI
[twitter-url]: https://x.com/TraceRootAI
