**Subject:** traceroot in December: Dec 13 hackathon in SF, plus Loops and MCP

**Preview text:** The winning team gets office hours with a YC General Partner. Also new: a loop that reviews your production traces on a schedule, and an MCP server for your assistant.

**From:** Xinwei He

---

Hi {{{FIRST_NAME|there}}},

This is the very first newsletter from traceroot, and I wanted to write it to you myself. We've been shipping fast these past two weeks, and I'm excited to share what's new with you, along with an invitation to come build with us in San Francisco on December 13.

**TL;DR**

- Loops shipped in v1.3.13. A loop reviews your production traces on a schedule and records recurring problems as Signals. [Read the blog →](https://traceroot.ai/blog/agentic-observability-loops-background-agent)
- traceroot mcp shipped in v1.3.14. Claude, ChatGPT, Cursor and Gemini CLI can read your traceroot project.
- On Sunday, December 13, we're co-hosting the Personal Agents Hackathon in San Francisco with Notte and smol machines. The winning team gets office hours with Jon Xu, General Partner at Y Combinator. [Apply through YC →](https://events.ycombinator.com/PersonalAgentsHackathon)

## Loops: a loop reviews your production traces on a schedule

Most traces never get read. A fault that shows up in a small share of runs and raises no error can go unnoticed for weeks.

We shipped Loops in [traceroot v1.3.13](https://github.com/traceroot-ai/traceroot/releases/tag/v1.3.13). A loop is a background AI agent that runs on a schedule. Each run reads your project's recent traces and records the problems that keep repeating as [Signals](https://traceroot.ai/docs/signals/introduction), including ones nobody wrote a rule for.

**1. Every recurring problem arrives with its evidence**

Each Signal comes with example traces, a count and one change worth trying.

![Signals list with the recurring problems one loop recorded and the traces each one affects](images/loop-signals-list.png)

![Signal recorded by a loop, with its summary, count and example traces](images/loop-signal-panel.png)

**2. Your team's decisions carry over to the next run**

When your team resolves or dismisses a Signal, the loop reads the reason on its next run. Dismissed Signals stay closed, and a resolved one reopens only if the problem comes back.

![Run summary that mentions a Signal the team dismissed as expected behaviour](images/loop-run-summary.png)

**3. You decide how deep each run goes**

You pick the model per loop and can switch it later: a larger model to find problems, a small one to keep the list current for about a cent a run.

![Runs list with duration, cost, summary and status for each run](images/loop-runs-list.png)

**The full walkthrough is on the blog**

The blog post covers how to set up a loop, what a run leaves behind and what each run cost on our test project. [Read the blog →](https://traceroot.ai/blog/agentic-observability-loops-background-agent)

**Getting started**

- Loops are live on traceroot cloud. You'll find **Loops** under **Detect** in your project.
- Start from one of three templates (Coding agents, Cost drivers, Custom) and change the instructions to fit your agent.
- Keep **Dry run** on for your first run to see what the loop would flag.
- Loops never edit your traces or sessions.
- The Free plan includes 30 loop runs.

[Button: Set up your first loop | https://app.traceroot.ai]

Read the [Loops blog post](https://traceroot.ai/blog/agentic-observability-loops-background-agent), the [v1.3.13 release notes](https://github.com/traceroot-ai/traceroot/releases/tag/v1.3.13) or the [Signals docs](https://traceroot.ai/docs/signals/introduction) for the details.

## traceroot mcp: ask your assistant about your traces

[traceroot v1.3.14](https://github.com/traceroot-ai/traceroot/releases/tag/v1.3.14) added a hosted MCP server at `https://mcp.traceroot.ai/mcp`. Connect it to Claude, ChatGPT, Cursor or Gemini CLI and ask about your project in plain words:

- What were my slowest traces today?
- What did the hallucination detector flag this week?
- Which datasets do I have, and what changed in the latest version?

The server is read-only, and each connection reads one project. [Connect your assistant →](https://traceroot.ai/docs/mcp/get-started)

## Personal Agents Hackathon: Sunday, December 13, San Francisco

We're co-hosting our first hackathon with [Notte](https://www.notte.cc/) and [smol machines](https://smolmachines.com/). You spend a Sunday building an agent that does a chore you'd rather skip: pay a bill, cancel a gym membership, dispute a charge. At 5:45 pm your agent does the chore live on stage.

**Prizes**

- Winning team: office hours with Jon Xu, General Partner at Y Combinator, plus $300 in cash from Photon
- 2nd place: $200 in cash from Photon
- Every participant: $100 in Photon API credits

**The day**

- 9:00 am doors, coffee and team matching. 10:00 am kickoff. 10:30 am hacking starts
- 5:30 pm code freeze, 5:45 pm live demos, 7:00 pm awards and drinks
- You build on Notte for the browser, smol machines for the sandbox and traceroot for traces and evals, with founders and engineers from all three teams in the room
- Judges: Agni Tripathi, Staff PM for AI Agents & LLM Systems at Intuit, and Vincent Zhan, Founder at Astorie

**How to apply**

- It's free. Come solo or bring a team. Every application is reviewed, and approved builders get the venue address
- Apply on [YC's event page](https://events.ycombinator.com/PersonalAgentsHackathon). A Luma RSVP alone does not count. Full details are on [Luma](https://luma.com/dfwf?utm_source=newsletter&utm_medium=email&utm_campaign=2026-12-personal-agents-hackathon&utm_content=loops-newsletter)
- Want to warm up? Try our open-source [Personal Agent Bench](https://github.com/traceroot-ai/personal-agent-bench), a set of everyday money chores for personal agents

[Button: Apply through YC | https://events.ycombinator.com/PersonalAgentsHackathon]

If you're in the Bay Area, I'd love to meet you there.

Try a loop this week, then reply and tell me what it found, or what you'd like it to check next. I read every reply. You can also find the team on [Discord](https://discord.gg/TM2m3CtKuC).

Best,
Xinwei He
traceroot | CEO

---

[Unsubscribe from product emails]({{{RESEND_UNSUBSCRIBE_URL}}})
traceroot, Inc. · 989 Market St, San Francisco, CA 94103
