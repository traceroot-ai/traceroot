import { describe, expect, it } from "vitest";
import { buildJudgeInput, JUDGE_INPUT_BUDGET_CHARS, sampleLines } from "../judge-input.js";

const row = (fields: Record<string, unknown>) =>
  JSON.stringify({
    trace_id: "t1",
    project_id: "p1",
    span_start_time: "2026-10-20T09:14:02.100000",
    span_end_time: "2026-10-20T09:14:03.350000",
    status: "OK",
    status_message: null,
    model_name: null,
    input_tokens: 61,
    total_tokens: 79,
    cost: null,
    ch_create_time: "2026-10-20T09:14:04",
    metadata: "{}",
    ...fields,
  });

const filler = (label: string, chars: number) => {
  let out = "";
  for (let i = 1; out.length < chars; i++) out += `${label} ${i}.\n`;
  return out;
};

describe("buildJudgeInput", () => {
  it("renders spans as text with numbers, parents and no internal columns", () => {
    const jsonl = [
      row({
        span_id: "a1",
        parent_span_id: null,
        name: "agent",
        span_kind: "AGENT",
        input: '"hi"',
        output: '"done"',
      }),
      row({
        span_id: "l1",
        parent_span_id: "a1",
        name: "chat",
        span_kind: "LLM",
        model_name: "gpt-x",
        input: JSON.stringify([
          { role: "system", content: "Be brief." },
          { role: "user", content: "hi" },
        ]),
        output: JSON.stringify({
          role: "assistant",
          content: null,
          tool_calls: [{ function: { name: "get_order", arguments: '{"id":1}' } }],
        }),
      }),
    ].join("\n");

    const { text, stats } = buildJudgeInput("t1", jsonl);

    expect(stats.pass).toBe(1);
    expect(text).toContain("[1] agent · AGENT · OK · 1.25s · 79 tokens");
    expect(text).toContain("[2] chat · LLM · gpt-x · OK");
    expect(text).toContain("parent [1]");
    expect(text).toContain("input system: Be brief.");
    expect(text).toContain('output assistant: [tool call] get_order({"id":1})');
    expect(text).not.toContain("ch_create_time");
    expect(text).not.toContain("project_id");
  });

  it("drops metadata values that copy the input or output, and known SDK copies", () => {
    const prompt = [{ role: "user", content: "Refund O-5521?" }];
    const jsonl = row({
      span_id: "l1",
      name: "ai.generateText",
      span_kind: "LLM",
      input: JSON.stringify(prompt),
      output: '"Approved."',
      metadata: JSON.stringify({
        "ai.prompt.messages": JSON.stringify(prompt),
        "ai.prompt": JSON.stringify({ messages: prompt }),
        "ai.response.text": "Approved.",
        "copy.of.output": "Approved.",
        "ai.settings.maxRetries": 2,
      }),
    });

    const { text, stats } = buildJudgeInput("t1", jsonl);

    expect(stats.dropped_metadata_values).toBe(4);
    expect(text).toContain("metadata ai.settings.maxRetries: 2");
    expect(text).not.toContain("copy.of.output");
    expect(text.match(/Refund O-5521/g)).toHaveLength(1);
  });

  it("always shortens long metadata values to head and tail", () => {
    const jsonl = row({
      span_id: "s1",
      name: "step",
      span_kind: "SPAN",
      metadata: JSON.stringify({ blob: `START${"x".repeat(5_000)}END` }),
    });

    const { text } = buildJudgeInput("t1", jsonl);

    expect(text).toContain("START");
    expect(text).toContain("END");
    expect(text).toContain("... (4008 chars truncated) ...");
  });

  it("pass 2 shortens long texts but keeps LLM outputs whole", () => {
    const answer = `FINAL ${"a".repeat(3_000)} ANSWER`;
    const jsonl = [
      row({
        span_id: "t1",
        name: "search",
        span_kind: "TOOL",
        input: '"q"',
        output: JSON.stringify(filler("Result line", 20_000)),
      }),
      row({
        span_id: "l1",
        name: "chat",
        span_kind: "LLM",
        input: '"q"',
        output: JSON.stringify(answer),
      }),
    ].join("\n");

    const { text, stats } = buildJudgeInput("t1", jsonl, { budgetChars: 10_000 });

    expect(stats.pass).toBe(2);
    // The keep length grows to use the budget, not just the 500-char minimum.
    expect(stats.keep_chars).toBeGreaterThan(2_000);
    expect(text.length).toBeLessThanOrEqual(10_000);
    expect(text).toContain(answer);
    expect(text).toMatch(/\.\.\. \(\d+ chars truncated\) \.\.\./);
    expect(text).toContain("Result line 1.");
  });

  it("pass 3 also shortens LLM outputs when they alone are over the budget", () => {
    const jsonl = Array.from({ length: 5 }, (_, i) =>
      row({
        span_id: `s${i}`,
        name: `step-${i}`,
        span_kind: "LLM",
        input: '"q"',
        output: JSON.stringify(filler("Out", 5_000)),
      }),
    ).join("\n");

    const { text, stats } = buildJudgeInput("t1", jsonl, { budgetChars: 12_000 });

    expect(stats.pass).toBe(3);
    expect(stats.shortened_texts).toBe(5);
    expect(text.length).toBeLessThanOrEqual(12_000);
    expect(text).not.toContain("SAMPLED VIEW");
  });

  it("pass 4 samples numbered lines under the budget", () => {
    const jsonl = Array.from({ length: 200 }, (_, i) =>
      row({
        span_id: `s${i}`,
        name: `step-${i}`,
        span_kind: "LLM",
        input: '"q"',
        output: JSON.stringify(filler("Out", 3_000)),
      }),
    ).join("\n");

    const { text, stats } = buildJudgeInput("t1", jsonl, { budgetChars: 20_000 });

    expect(stats.pass).toBe(4);
    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(text).toContain("[SAMPLED VIEW: Showing ~");
    expect(text.split("\n")[0]).toMatch(/^L\d+: TRACE t1 · 200 spans/);
  });

  it("samples a span with more messages than a spread can pass as arguments", () => {
    // One field per message: spreading this many into push() or Math.max() overflows the stack.
    const messages = Array.from({ length: 200_000 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `turn ${i}`,
    }));
    const jsonl = row({
      span_id: "l1",
      name: "chat",
      span_kind: "LLM",
      input: JSON.stringify(messages),
      output: '"done"',
    });

    const { text, stats } = buildJudgeInput("t1", jsonl);

    expect(stats.pass).toBe(4);
    expect(text.length).toBeLessThanOrEqual(JUDGE_INPUT_BUDGET_CHARS);
    expect(text).toMatch(/\[SAMPLED VIEW: Showing ~\d+% of 200,004 lines\./);
    expect(text).toContain("input user: turn 0");
  });

  describe("SDK copies", () => {
    const prompt = `PROMPT ${"p".repeat(3_000)} END`;
    const span = (input: string) =>
      row({
        span_id: "a1",
        name: "ai.generateText",
        span_kind: "AGENT",
        input,
        output: '"done"',
        metadata: JSON.stringify({ "ai.prompt": prompt, "ai.response.text": "done" }),
      });

    it("keeps a copy whole when its column is empty", () => {
      const { text, stats } = buildJudgeInput("t1", span(""));
      expect(stats.dropped_metadata_values).toBe(1);
      expect(text).toContain(`metadata ai.prompt: ${prompt}`);
    });

    it("drops a copy when its column is set", () => {
      const { text, stats } = buildJudgeInput("t1", span('"hi"'));
      expect(stats.dropped_metadata_values).toBe(2);
      expect(text).not.toContain("PROMPT");
    });

    it("keeps an output copy when the output column is empty", () => {
      const { text, stats } = buildJudgeInput(
        "t1",
        row({
          span_id: "a1",
          name: "ai.generateText",
          span_kind: "AGENT",
          input: '"hi"',
          metadata: JSON.stringify({ "ai.prompt": "hi", "ai.response.text": "ANSWER" }),
        }),
      );
      expect(stats.dropped_metadata_values).toBe(1);
      expect(text).toContain("metadata ai.response.text: ANSWER");
    });

    it("keeps only one input copy when ai.prompt and ai.prompt.messages are both present", () => {
      const messages = JSON.stringify([{ role: "user", content: "MESSAGES" }]);
      const { text, stats } = buildJudgeInput(
        "t1",
        row({
          span_id: "a1",
          name: "ai.generateText",
          span_kind: "AGENT",
          output: '"done"',
          metadata: JSON.stringify({ "ai.prompt": prompt, "ai.prompt.messages": messages }),
        }),
      );
      expect(stats.dropped_metadata_values).toBe(1);
      expect(text).toContain("MESSAGES");
      expect(text).not.toContain("PROMPT");
    });

    it("skips an empty ai.prompt.messages and keeps ai.prompt", () => {
      const { text } = buildJudgeInput(
        "t1",
        row({
          span_id: "a1",
          name: "ai.generateText",
          span_kind: "AGENT",
          output: '"done"',
          metadata: JSON.stringify({ "ai.prompt.messages": "[]", "ai.prompt": prompt }),
        }),
      );
      expect(text).toContain(`metadata ai.prompt: ${prompt}`);
    });
  });

  describe("repeats in a direct child", () => {
    const system = "You are a support agent. Answer from the order record only.";
    const question = "Where is order O-5521, and when will it arrive?";
    const answer = "Order O-5521 shipped on Friday and should arrive on Monday by noon.";
    const agent = (fields: Record<string, unknown> = {}) =>
      row({
        span_id: "a1",
        name: "ai.generateText",
        span_kind: "AGENT",
        input: JSON.stringify({
          system,
          messages: [{ role: "user", content: [{ type: "text", text: question }] }],
        }),
        output: '"ok"',
        ...fields,
      });
    const llm = (fields: Record<string, unknown> = {}) =>
      row({
        span_id: "l1",
        parent_span_id: "a1",
        name: "ai.generateText.doGenerate",
        span_kind: "LLM",
        input: JSON.stringify([
          { role: "system", content: system },
          { role: "user", content: [{ type: "text", text: question }] },
        ]),
        output: '"ok"',
        ...fields,
      });

    it("shows a prompt object once when the child holds it as messages", () => {
      const { text, stats } = buildJudgeInput("t1", [agent(), llm()].join("\n"));

      expect(stats.collapsed_fields).toBe(1);
      expect(text).toContain("input: (same as input of [2])");
      expect(text).toContain(`input system: ${system}`);
      expect(text.match(/Where is order O-5521/g)).toHaveLength(1);
    });

    it("keeps both when the texts differ", () => {
      const other = "Cancel order O-5521 and refund the card it was paid with.";
      const jsonl = [
        agent(),
        llm({ input: JSON.stringify([{ role: "user", content: other }]) }),
      ].join("\n");

      const { text, stats } = buildJudgeInput("t1", jsonl);

      expect(stats.collapsed_fields).toBe(0);
      expect(text).toContain(question);
      expect(text).toContain(other);
      expect(text).not.toContain("same as");
    });

    it("compares only direct children, not a grandchild", () => {
      const step = row({
        span_id: "s1",
        parent_span_id: "a1",
        name: "step",
        span_kind: "SPAN",
        input: '"step 1"',
      });
      const jsonl = [agent(), step, llm({ span_id: "l1", parent_span_id: "s1" })].join("\n");

      const { text, stats } = buildJudgeInput("t1", jsonl);

      expect(stats.collapsed_fields).toBe(0);
      expect(text.match(/Where is order O-5521/g)).toHaveLength(2);
    });

    it("shows an output once when the child repeats it", () => {
      const jsonl = [
        agent({ output: JSON.stringify(answer) }),
        llm({ output: JSON.stringify({ role: "assistant", content: answer }) }),
      ].join("\n");

      const { text, stats } = buildJudgeInput("t1", jsonl);

      expect(stats.collapsed_fields).toBe(2);
      expect(text).toContain("output: (same as output of [2])");
      expect(text).toContain(`output assistant: ${answer}`);
      expect(text.match(/shipped on Friday/g)).toHaveLength(1);
    });

    it("names the matching child's number and keeps the other children", () => {
      const jsonl = [
        row({ span_id: "r1", name: "request", span_kind: "SPAN" }),
        agent({ parent_span_id: "r1" }),
        row({
          span_id: "t1",
          parent_span_id: "a1",
          name: "lookup",
          span_kind: "TOOL",
          input: '{"order":"O-5521"}',
        }),
        llm(),
      ].join("\n");

      const { text } = buildJudgeInput("t1", jsonl);

      expect(text).toContain("[2] ai.generateText · AGENT");
      expect(text).toContain("input: (same as input of [4])");
      expect(text).toContain("[4] ai.generateText.doGenerate · LLM");
      expect(text).toContain('input: {"order":"O-5521"}');
    });

    it("keeps the text the child lacks after the marker", () => {
      const jsonl = [
        agent({ input: JSON.stringify(`${question} ${system} Thanks!`) }),
        llm({ input: JSON.stringify(`${question} ${system}`) }),
      ].join("\n");

      const { text, stats } = buildJudgeInput("t1", jsonl);

      expect(stats.collapsed_fields).toBe(1);
      expect(text).toContain("input:\n(same as input of [2]) plus:\nThanks!");
    });

    it("keeps an LLM output's extra text whole in pass 2", () => {
      const reply = "A".repeat(20_000);
      const extra = `EXTRA ${"e".repeat(1_500)} END`;
      const jsonl = [
        row({
          span_id: "p1",
          name: "chat",
          span_kind: "LLM",
          input: '"q"',
          output: JSON.stringify(`${reply} ${extra}`),
        }),
        row({
          span_id: "c1",
          parent_span_id: "p1",
          name: "chat",
          span_kind: "LLM",
          input: '"q"',
          output: JSON.stringify(reply),
        }),
        row({
          span_id: "t1",
          parent_span_id: "p1",
          name: "search",
          span_kind: "TOOL",
          output: JSON.stringify("R".repeat(30_000)),
        }),
      ].join("\n");

      const { text, stats } = buildJudgeInput("t1", jsonl, { budgetChars: 23_000 });

      expect(stats.pass).toBe(2);
      expect(stats.collapsed_fields).toBe(1);
      expect(text).toContain(extra);
    });

    it("keeps both when they differ in a message whose body is under parts", () => {
      const other = "Cancel order O-5521 and refund the card it was paid with.";
      const messages = (body: string) =>
        JSON.stringify([
          { role: "system", content: system },
          { role: "user", parts: [{ type: "text", content: body }] },
        ]);
      const parent = agent({ input: messages(question) });
      const child = llm({ input: messages(other) });

      const { text, stats } = buildJudgeInput("t1", [parent, child].join("\n"));

      expect(stats.collapsed_fields).toBe(0);
      expect(text).toContain(question);
      expect(text).toContain(other);
      expect(text).not.toContain("same as");
    });
  });

  it("shows a record that has a role field whole, not as an empty message", () => {
    const user = { id: 42, name: "Ann Lee", role: "admin", plan: "enterprise" };
    const jsonl = row({
      span_id: "t1",
      name: "get_user",
      span_kind: "TOOL",
      input: JSON.stringify({ user_id: 42 }),
      output: JSON.stringify(user),
    });

    const { text } = buildJudgeInput("t1", jsonl);

    expect(text).toContain(`output admin: ${JSON.stringify(user)}`);
  });

  it("shows a message whole when its body is under neither content nor tool_calls", () => {
    // The OpenTelemetry GenAI shape keeps the body under `parts`.
    const question = {
      role: "user",
      parts: [{ type: "text", content: "Who can approve refunds?" }],
    };
    const answer = { role: "assistant", parts: [{ type: "text", content: "Ann Lee can." }] };
    const jsonl = row({
      span_id: "l1",
      name: "chat",
      span_kind: "LLM",
      input: JSON.stringify([question]),
      output: JSON.stringify([answer]),
    });

    const { text } = buildJudgeInput("t1", jsonl);

    expect(text).toContain(`input user: ${JSON.stringify(question)}`);
    expect(text).toContain(`output assistant: ${JSON.stringify(answer)}`);
  });

  it("leaves the bytes of an inline file out of a message shown whole", () => {
    // The OpenTelemetry GenAI shape holds an inline file as base64, in a `blob` part's `content`.
    const message = (bytes: string | null) => ({
      role: "user",
      parts: [
        { type: "text", content: "What is on this receipt?" },
        { type: "blob", modality: "image", mime_type: "image/png", content: bytes },
      ],
    });
    const jsonl = row({
      span_id: "l1",
      name: "chat",
      span_kind: "LLM",
      input: JSON.stringify([message("iVBORw0KGgo".repeat(40_000)), message(null)]),
      output: '"A coffee and a bagel."',
    });

    const { text, stats } = buildJudgeInput("t1", jsonl);

    expect(stats.pass).toBe(1);
    expect(text).toContain(`input user: ${JSON.stringify(message("[blob]"))}`);
    // A part recorded without its bytes is left as it is.
    expect(text).toContain(`input user: ${JSON.stringify(message(null))}`);
  });

  it.each(["", " \n"])("shows a message whole when its content is %j", (content) => {
    // The body is under `function_call`, next to empty or blank text instead of null.
    const call = {
      role: "assistant",
      content,
      function_call: { name: "get_weather", arguments: '{"city":"Paris"}' },
    };
    const jsonl = row({
      span_id: "l1",
      name: "chat",
      span_kind: "LLM",
      input: '"What is the weather in Paris?"',
      output: JSON.stringify(call),
    });

    const { text } = buildJudgeInput("t1", jsonl);

    expect(text).toContain(`output assistant: ${JSON.stringify(call)}`);
  });

  describe("multi-turn sibling prefix deduplication", () => {
    it("collapses repeated system prompt and prior turns across sequential sibling LLM spans", () => {
      const system =
        "You are an e-commerce operations copilot. Follow RBAC policies and never expose credentials.";
      const u1 = "Check inventory for product SKU-404 across all warehouses.";
      const a1 = {
        role: "assistant",
        content: null,
        tool_calls: [{ function: { name: "check_stock", arguments: '{"sku":"SKU-404"}' } }],
      };
      const t1 = { role: "tool", content: '{"sku":"SKU-404","qty":0}' };
      const u2 = "Now alert the warehouse team on Slack.";

      const jsonl = [
        row({ span_id: "root", name: "POST /chat", span_kind: "AGENT", input: '"start"' }),
        row({
          span_id: "llm-1",
          parent_span_id: "root",
          name: "chat",
          span_kind: "LLM",
          input: JSON.stringify([
            { role: "system", content: system },
            { role: "user", content: u1 },
          ]),
          output: JSON.stringify(a1),
        }),
        row({
          span_id: "llm-2",
          parent_span_id: "root",
          name: "chat",
          span_kind: "LLM",
          input: JSON.stringify([
            { role: "system", content: system },
            { role: "user", content: u1 },
            a1,
            t1,
          ]),
          output: '"Out of stock."',
        }),
        row({
          span_id: "llm-3",
          parent_span_id: "root",
          name: "chat",
          span_kind: "LLM",
          input: JSON.stringify([
            { role: "system", content: system },
            { role: "user", content: u1 },
            a1,
            t1,
            { role: "assistant", content: "Out of stock." },
            { role: "user", content: u2 },
          ]),
          output: '"Alert sent."',
        }),
      ].join("\n");

      const { text, stats } = buildJudgeInput("t-multi", jsonl);

      expect(stats.collapsed_fields).toBe(6);
      expect(text).toContain("input prefix: (same first 2 input messages as [2])");
      expect(text).toContain("input prefix: (same first 4 input messages as [3])");
      expect(text.match(/Follow RBAC policies/g)).toHaveLength(1);
      expect(text).toContain("Out of stock.");
      expect(text).toContain(u2);
    });

    it("unwraps { messages: [...] } objects (OpenAI/OpenInference) and deduplicates sibling prefixes", () => {
      const system =
        "You are an operations copilot. Only query permitted tools for the current store and follow workspace RBAC policies.";
      const u1 = "Check low-stock items for the current store across all active warehouses.";
      const jsonl = [
        row({ span_id: "root", name: "POST /chat", span_kind: "AGENT", input: '"start"' }),
        row({
          span_id: "llm-1",
          parent_span_id: "root",
          name: "AsyncCompletions",
          span_kind: "LLM",
          input: JSON.stringify({
            messages: [
              { role: "system", content: system },
              { role: "user", content: u1 },
            ],
          }),
          output: '"calling tool"',
        }),
        row({
          span_id: "llm-2",
          parent_span_id: "root",
          name: "AsyncCompletions",
          span_kind: "LLM",
          input: JSON.stringify({
            messages: [
              { role: "system", content: system },
              { role: "user", content: u1 },
              { role: "assistant", content: "calling tool" },
              { role: "tool", content: '{"error":"upstream timeout"}' },
            ],
          }),
          output: '"Tool timed out."',
        }),
      ].join("\n");

      const { text, stats } = buildJudgeInput("t-oi", jsonl);

      expect(stats.collapsed_fields).toBe(2);
      expect(text).toContain("input prefix: (same first 2 input messages as [2])");
      expect(text.match(/Only query permitted tools/g)).toHaveLength(1);
      expect(text).toContain("upstream timeout");
    });
  });

  it("skips lines that are not JSON objects", () => {
    const { stats } = buildJudgeInput(
      "t1",
      `not json\n[1]\n${row({ span_id: "a", name: "x", span_kind: "SPAN" })}`,
    );
    expect(stats.skipped_lines).toBe(2);
    expect(stats.span_count).toBe(1);
  });
});

describe("sampleLines", () => {
  it("returns short text unchanged", () => {
    expect(sampleLines("a\nb", 100)).toBe("a\nb");
  });

  it("keeps the first lines, adds the note and stays under the budget", () => {
    const text = Array.from({ length: 1_000 }, (_, i) => `line ${i}`).join("\n");
    const out = sampleLines(text, 2_000);
    const lines = out.split("\n");
    expect(out.length).toBeLessThanOrEqual(2_000);
    expect(lines[0]).toBe("L0001: line 0");
    expect(lines[3]).toMatch(/^\[SAMPLED VIEW: Showing ~\d+% of 1,000 lines\./);
  });
});
