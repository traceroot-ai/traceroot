import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildJudgeInput } from "../judge-input.js";

const row = (fields: Record<string, unknown>) =>
  JSON.stringify({
    trace_id: "t-golden",
    project_id: "p1",
    span_start_time: "2026-10-20T09:14:02.100000",
    span_end_time: "2026-10-20T09:14:03.350000",
    status: "OK",
    status_message: null,
    model_name: null,
    total_tokens: 0,
    cost: null,
    metadata: "{}",
    ...fields,
  });

const at = (s: number) => `2026-10-20T09:14:${String(s).padStart(2, "0")}.000000`;
const system = { role: "system", content: "You are a refund agent. Be brief." };
const user = { role: "user", content: "Refund order O-5521, it arrived broken." };
const call = {
  role: "assistant",
  content: null,
  tool_calls: [
    { id: "c1", type: "function", function: { name: "get_order", arguments: '{"id":"O-5521"}' } },
  ],
};
const toolMsg = { role: "tool", tool_call_id: "c1", content: '{"status":"delivered","total":42}' };
const answer = { role: "assistant", content: "Refunded $42 for O-5521." };
const thanks = { role: "user", content: "Thanks!\nAlso, line two of my note." };
const envelope = (message: Record<string, unknown>) =>
  JSON.stringify({
    id: "x",
    choices: [{ index: 0, message, finish_reason: "stop" }],
    model: "gpt-x",
  });
const llm = (
  id: string,
  s: number,
  messages: unknown[],
  out: Record<string, unknown>,
  extra = {},
) =>
  row({
    span_id: id,
    parent_span_id: "a1",
    name: "chat",
    span_kind: "LLM",
    model_name: "gpt-x",
    total_tokens: 120,
    span_start_time: at(s),
    span_end_time: at(s + 1),
    input: JSON.stringify({ model: "gpt-x", messages }),
    output: envelope(out),
    ...extra,
  });

/** A three-call chat agent with a tool and growing history, plus an error span. */
const multiTurn = [
  row({
    span_id: "a1",
    parent_span_id: null,
    name: "refund-agent",
    span_kind: "AGENT",
    span_start_time: at(1),
    span_end_time: at(30),
    input: JSON.stringify("Refund order O-5521, it arrived broken."),
    output: JSON.stringify("Refunded $42 for O-5521. Customer thanked us."),
    git_source_file: "agent.py",
    git_source_line: 42,
    git_source_function: "run",
  }),
  llm("l1", 2, [system, user], call),
  row({
    span_id: "t1",
    parent_span_id: "a1",
    name: "get_order",
    span_kind: "TOOL",
    span_start_time: at(4),
    span_end_time: at(5),
    input: '{"id":"O-5521"}',
    output: '{"status":"delivered","total":42}',
  }),
  llm("l2", 6, [system, user, call, toolMsg], answer),
  row({
    span_id: "e1",
    parent_span_id: "a1",
    name: "notify",
    span_kind: "SPAN",
    status: "ERROR",
    status_message: "SMTP timeout\nafter 30s",
    span_start_time: at(8),
    span_end_time: at(9),
    metadata: JSON.stringify({ "retry.count": 3, note: "x".repeat(1500) }),
  }),
  llm("l3", 10, [system, user, call, toolMsg, answer, thanks], {
    role: "assistant",
    content: "You're welcome.",
  }),
].join("\n");

/** Vercel AI SDK parent/child pair with metadata copies. */
const vercelPair = [
  row({
    span_id: "g1",
    parent_span_id: null,
    name: "ai.generateText",
    span_kind: "LLM",
    input: JSON.stringify([{ role: "user", content: "Summarise the ticket." }]),
    output: JSON.stringify("Ticket is about a late refund."),
    metadata: JSON.stringify({
      "ai.prompt.messages": JSON.stringify([{ role: "user", content: "Summarise the ticket." }]),
      "ai.response.text": "Ticket is about a late refund.",
      "ai.model.id": "gpt-x",
    }),
  }),
  row({
    span_id: "g2",
    parent_span_id: "g1",
    name: "ai.generateText.doGenerate",
    span_kind: "LLM",
    model_name: "gpt-x",
    input: "",
    output: "",
    metadata: JSON.stringify({
      "ai.prompt.messages": JSON.stringify([{ role: "user", content: "Summarise the ticket." }]),
      "ai.response.text": "Ticket is about a late refund.",
    }),
  }),
  "not json",
].join("\n");

const filler = (label: string, chars: number) => {
  let out = "";
  for (let i = 1; out.length < chars; i++) out += `${label} ${i}.\n`;
  return out;
};

/** Long tool output and long LLM output, to hit the shortening passes. */
const oversize = [
  row({
    span_id: "r",
    parent_span_id: null,
    name: "root",
    span_kind: "AGENT",
    span_start_time: at(1),
    span_end_time: at(20),
  }),
  row({
    span_id: "tl",
    parent_span_id: "r",
    name: "search",
    span_kind: "TOOL",
    span_start_time: at(2),
    span_end_time: at(3),
    input: '{"q":"refund"}',
    output: JSON.stringify(filler("doc line", 6000)),
  }),
  row({
    span_id: "ll",
    parent_span_id: "r",
    name: "chat",
    span_kind: "LLM",
    span_start_time: at(4),
    span_end_time: at(5),
    input: JSON.stringify([{ role: "user", content: filler("question", 3000) }]),
    output: JSON.stringify({ role: "assistant", content: filler("answer", 4000) }),
  }),
].join("\n");

/** Name, spans.jsonl and budget of each trace with a golden rendering. */
const CASES: [string, string, number | undefined][] = [
  ["multi-turn", multiTurn, undefined],
  ["vercel-pair", vercelPair, undefined],
  ["oversize pass 2", oversize, 9000],
  ["oversize pass 3", oversize, 4500],
  ["oversize pass 4", oversize, 1500],
];

/** buildJudgeInput's output for these traces. The two long ones are pinned by hash. */
const GOLDEN_TEXT: Record<string, string> = {
  "multi-turn": [
    "TRACE t-golden · 6 spans, in start order",
    "",
    "[1] refund-agent · AGENT · OK · 29.0s",
    "input: Refund order O-5521, it arrived broken.",
    "output: Refunded $42 for O-5521. Customer thanked us.",
    "git source file: agent.py",
    "git source line: 42",
    "git source function: run",
    "",
    "[2] chat · LLM · gpt-x · OK · 1.00s · 120 tokens · parent [1]",
    'input: {"model":"gpt-x","messages":[{"role":"system","content":"You are a refund agent. Be brief."},{"role":"user","content":"Refund order O-5521, it arrived broken."}]}',
    'output: {"id":"x","choices":[{"index":0,"message":{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"get_order","arguments":"{\\"id\\":\\"O-5521\\"}"}}]},"finish_reason":"stop"}],"model":"gpt-x"}',
    "",
    "[3] get_order · TOOL · OK · 1.00s · parent [1]",
    'input: {"id":"O-5521"}',
    'output: {"status":"delivered","total":42}',
    "",
    "[4] chat · LLM · gpt-x · OK · 1.00s · 120 tokens · parent [1]",
    'input: {"model":"gpt-x","messages":[{"role":"system","content":"You are a refund agent. Be brief."},{"role":"user","content":"Refund order O-5521, it arrived broken."},{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"get_order","arguments":"{\\"id\\":\\"O-5521\\"}"}}]},{"role":"tool","tool_call_id":"c1","content":"{\\"status\\":\\"delivered\\",\\"total\\":42}"}]}',
    'output: {"id":"x","choices":[{"index":0,"message":{"role":"assistant","content":"Refunded $42 for O-5521."},"finish_reason":"stop"}],"model":"gpt-x"}',
    "",
    "[5] notify · SPAN · ERROR · 1.00s · parent [1]",
    "status message:",
    "SMTP timeout",
    "after 30s",
    "metadata retry.count: 3",
    "metadata note:",
    "x".repeat(500),
    "... (500 chars truncated) ...",
    "x".repeat(500),
    "",
    "[6] chat · LLM · gpt-x · OK · 1.00s · 120 tokens · parent [1]",
    'input: {"model":"gpt-x","messages":[{"role":"system","content":"You are a refund agent. Be brief."},{"role":"user","content":"Refund order O-5521, it arrived broken."},{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"get_order","arguments":"{\\"id\\":\\"O-5521\\"}"}}]},{"role":"tool","tool_call_id":"c1","content":"{\\"status\\":\\"delivered\\",\\"total\\":42}"},{"role":"assistant","content":"Refunded $42 for O-5521."},{"role":"user","content":"Thanks!\\nAlso, line two of my note."}]}',
    'output: {"id":"x","choices":[{"index":0,"message":{"role":"assistant","content":"You\'re welcome."},"finish_reason":"stop"}],"model":"gpt-x"}',
  ].join("\n"),
  "vercel-pair": [
    "TRACE t-golden · 2 spans, in start order",
    "",
    "[1] ai.generateText · LLM · OK · 1.25s",
    "input user: Summarise the ticket.",
    "output: (same as output of [2])",
    "metadata ai.model.id: gpt-x",
    "",
    "[2] ai.generateText.doGenerate · LLM · gpt-x · OK · 1.25s · parent [1]",
    "metadata ai.prompt.messages user: Summarise the ticket.",
    "metadata ai.response.text: Ticket is about a late refund.",
  ].join("\n"),
  "oversize pass 4": [
    "L001: TRACE t-golden · 3 spans, in start order",
    "L002: ",
    "L003: [1] root · AGENT · OK · 19.0s",
    "[SAMPLED VIEW: Showing ~24% of 258 lines. Gaps in line numbers indicate omitted content.]",
    "L004: ",
    "L008: doc line 1.",
    "L012: doc line 5.",
    "L016: doc line 9.",
    "L020: doc line 13.",
    "L024: doc line 17.",
    "L028: doc line 21.",
    "L032: doc line 25.",
    "L036: doc line 29.",
    "L041: doc line 34.",
    "L045: doc line 38.",
    "L049: line 402.",
    "L053: doc line 406.",
    "L057: doc line 410.",
    "L061: doc line 414.",
    "L065: doc line 418.",
    "L069: doc line 422.",
    "L073: doc line 426.",
    "L078: doc line 431.",
    "L082: doc line 435.",
    "L086: ",
    "L090: question 2.",
    "L094: question 6.",
    "L098: question 10.",
    "L102: question 14.",
    "L106: question 18.",
    "L110: question 22.",
    "L115: question 27.",
    "L119: question 31.",
    "L123: question 35.",
    "L127: question 39.",
    "L131: question 188.",
    "L135: question 192.",
    "L139: question 196.",
    "L143: question 200.",
    "L147: question 204.",
    "L152: question 209.",
    "L156: question 213.",
    "L160: question 217.",
    "L164: question 221.",
    "L168: answer 1.",
    "L172: answer 5.",
    "L176: answer 9.",
    "L180: answer 13.",
    "L184: answer 17.",
    "L189: answer 22.",
    "L193: answer 26.",
    "L197: answer 30.",
    "L201: answer 34.",
    "L205: answer 38.",
    "L209: answer 42.",
    "L213: answer 46.",
    "L217: answer 303.",
    "L221: answer 307.",
    "L226: answer 312.",
    "L230: answer 316.",
    "L234: answer 320.",
    "L238: answer 324.",
    "L242: answer 328.",
    "L246: answer 332.",
    "L250: answer 336.",
    "L254: answer 340.",
  ].join("\n"),
};
const GOLDEN_SHA256: Record<string, string> = {
  "oversize pass 2": "534bf478d4cbdc7fecbc54909d661b2927309a0eb1ae0e8dee319ca11375ec94",
  "oversize pass 3": "7e89b6676f9b28cd349b89b79a29dceeb40f299be8b426042b5ebce8e212c179",
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

describe("buildJudgeInput golden output", () => {
  it.each(CASES)("renders %s byte for byte", (name, jsonl, budgetChars) => {
    const { text } = buildJudgeInput("t-golden", jsonl, { budgetChars });
    if (name in GOLDEN_TEXT) expect(text).toBe(GOLDEN_TEXT[name]);
    else expect(sha256(text)).toBe(GOLDEN_SHA256[name]);
  });
});
