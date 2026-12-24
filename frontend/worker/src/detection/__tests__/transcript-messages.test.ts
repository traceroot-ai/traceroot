import { describe, expect, it } from "vitest";
import {
  inputMessages,
  outputMessages,
  parsed,
  resultKey,
  sdkOutput,
  squash,
  type Msg,
} from "../transcript-messages.js";
import type { JsonValue } from "../typesafe-client.js";

const lines = (messages: Msg[]) => messages.map((msg) => `${msg.role}: ${msg.text}`);

function read(value: JsonValue): { messages: Msg[]; tools: string[] } {
  const result = inputMessages(value);
  if (!result) throw new Error("input did not parse as messages");
  return result;
}

const readOne = (message: JsonValue): Msg => read([message]).messages[0];

const chatCall = (args: string, id = "c1"): JsonValue => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name: "weather", arguments: args } }],
});

/** `depth` arrays inside each other, as JSON text. */
const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);

describe("inputMessages", () => {
  it("reads a messages array with a tool call and its result", () => {
    const { messages, tools } = read([
      { role: "system", content: "Be brief." },
      { role: "user", content: [{ type: "text", text: "Weather?" }] },
      chatCall('{"city": "Oslo"}'),
      { role: "tool", tool_call_id: "c1", content: "5C" },
    ]);
    expect(lines(messages)).toEqual([
      "system: Be brief.",
      "user: Weather?",
      'assistant: [tool call] weather({"city": "Oslo"})',
      "tool: 5C",
    ]);
    expect(messages[2].calls).toEqual([{ id: "c1", name: "weather", args: '{"city":"Oslo"}' }]);
    expect(messages[3].results).toEqual([{ id: "c1", key: "5C" }]);
    expect(messages.map((msg) => msg.resultsOnly)).toEqual([false, false, false, true]);
    expect(tools).toEqual([]);
  });

  it("keeps a request body's system prompt and tools, and drops its parameters", () => {
    const { messages, tools } = read({
      model: "gpt-x",
      temperature: 0,
      system: "Be brief.",
      messages: [{ role: "user", content: "Hi" }],
      tools: [
        { type: "function", function: { name: "weather", parameters: {} } },
        { name: "issue_refund", description: "Refund to the\n original payment method." },
        { name: "weather", description: "a duplicate" },
        { type: "nameless" },
      ],
    });
    expect(lines(messages)).toEqual(["system: Be brief.", "user: Hi"]);
    expect(tools).toEqual(["weather", "issue_refund: Refund to the original payment method."]);
  });

  it("reads tool-use and tool-result content parts", () => {
    const { messages } = read([
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking." },
          { type: "tool_use", id: "c1", name: "weather", input: { city: "Oslo" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "5C" }] },
        ],
      },
    ]);
    expect(messages[0].text).toBe('Checking.\n[tool call] weather({"city":"Oslo"})');
    expect(messages[0].calls).toEqual([{ id: "c1", name: "weather", args: '{"city":"Oslo"}' }]);
    expect(messages[1].results).toEqual([{ id: "c1", key: "5C" }]);
    expect(messages[1].resultsOnly).toBe(true);
  });

  it("does not call a message with text beside its tool result results-only", () => {
    const msg = readOne({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "c1", content: "5C" },
        { type: "text", text: "And tomorrow?" },
      ],
    });
    expect(msg.results).toHaveLength(1);
    expect(msg.resultsOnly).toBe(false);
  });

  it("reads Responses API items and skips reasoning", () => {
    const { messages } = read({
      model: "gpt-x",
      instructions: "Be brief.",
      input: [
        { role: "user", content: [{ type: "input_text", text: "Weather?" }] },
        { type: "reasoning", summary: [] },
        { type: "function_call", call_id: "c1", name: "weather", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "5C" },
      ],
    });
    expect(lines(messages)).toEqual([
      "system: Be brief.",
      "user: Weather?",
      "assistant: [tool call] weather({})",
      "tool: [tool result] 5C",
    ]);
    expect(messages[2].calls).toEqual([{ id: "c1", name: "weather", args: "{}" }]);
    expect(messages[3].results).toEqual([{ id: "c1", key: "5C" }]);
    expect(lines(read({ model: "gpt-x", input: "Weather?" }).messages)).toEqual(["user: Weather?"]);
  });

  it("reads OpenTelemetry GenAI parts", () => {
    const { messages } = read([
      { role: "user", parts: [{ type: "text", content: "Weather?" }] },
      {
        role: "assistant",
        parts: [{ type: "tool_call", id: "c1", name: "weather", arguments: { city: "Oslo" } }],
      },
      { role: "tool", parts: [{ type: "tool_call_response", id: "c1", response: "5C" }] },
    ]);
    expect(lines(messages)).toEqual([
      "user: Weather?",
      'assistant: [tool call] weather({"city":"Oslo"})',
      "tool: [tool result] 5C",
    ]);
    expect(messages[2].results).toEqual([{ id: "c1", key: "5C" }]);
  });

  it("reads the AI SDK prompt object", () => {
    expect(lines(read({ system: "Be brief.", prompt: "Hi" }).messages)).toEqual([
      "system: Be brief.",
      "user: Hi",
    ]);
    const { messages } = read({
      messages: [
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "c1", toolName: "weather", result: "5C" }],
        },
      ],
    });
    expect(lines(messages)).toEqual(["tool: [tool result weather] 5C"]);
    expect(messages[0].results).toEqual([{ id: "c1", key: "5C" }]);
  });

  it("reads the older function_call field", () => {
    const msg = readOne({
      role: "assistant",
      content: null,
      function_call: { name: "weather", arguments: "{}" },
    });
    expect(msg.text).toBe("[tool call] weather({})");
    expect(msg.calls).toEqual([{ name: "weather", args: "{}" }]);
  });

  it("reads one message and plain text", () => {
    expect(lines(read({ role: "user", content: "Hi" }).messages)).toEqual(["user: Hi"]);
    expect(lines(read("Hi").messages)).toEqual(["user: Hi"]);
  });

  it.each<[string, JsonValue]>([
    ["null", null],
    ["a number", 7],
    ["empty text", ""],
    ["an empty array", []],
    ["an empty object", {}],
    ["an array of strings", ["Hi"]],
    ["an array where one item is not a message", [{ role: "user", content: "Hi" }, { id: 1 }]],
    ["a request body with such an array", { messages: [{ id: 1 }] }],
    ["a request body without messages", { model: "gpt-x", messages: [] }],
    ["an unrelated object", { query: "Hi" }],
    ["a prompt beside unknown keys", { prompt: "Hi", model: "gpt-x" }],
  ])("returns null for %s", (_name, value) => {
    expect(inputMessages(value)).toBeNull();
  });
});

describe("outputMessages", () => {
  it("reads a choices envelope, chat and text", () => {
    const messages = outputMessages({
      id: "r1",
      choices: [
        { index: 0, message: { role: "assistant", content: "Cold." }, finish_reason: "stop" },
        { index: 1, message: { content: "Very." } },
        { index: 2, text: "Icy." },
      ],
      usage: { total_tokens: 9 },
    });
    expect(lines(messages)).toEqual(["assistant: Cold.", "assistant: Very.", "assistant: Icy."]);
  });

  it("reads a Responses API output list", () => {
    const messages = outputMessages({
      output: [
        { type: "reasoning", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "5C." }] },
        { type: "function_call", call_id: "c1", name: "weather", arguments: "{}" },
      ],
    });
    expect(lines(messages)).toEqual(["assistant: 5C.", "assistant: [tool call] weather({})"]);
  });

  // The same items arrive as a response's `output` or as a bare array.
  it.each<[string, (items: JsonValue[]) => JsonValue]>([
    ["an output list", (items) => ({ id: "r1", output: items })],
    ["a top-level array", (items) => items],
  ])("hides reasoning items in %s, but not items it does not recognise", (_name, wrap) => {
    const reasoning = { type: "reasoning", summary: [], encrypted_content: "hidden" };
    const message = { type: "message", role: "assistant", content: "5C." };
    expect(outputMessages(wrap([reasoning, reasoning]))).toEqual([]);
    expect(lines(outputMessages(wrap([reasoning, message])))).toEqual(["assistant: 5C."]);
    for (const items of [[{ type: "zzz" }], [reasoning, { type: "zzz" }]]) {
      const value = wrap(items);
      expect(lines(outputMessages(value))).toEqual([`assistant: ${JSON.stringify(value)}`]);
    }
  });

  it("reads one message, a list of messages and GenAI parts", () => {
    const cold = { role: "assistant", content: "Cold." };
    expect(lines(outputMessages(cold))).toEqual(["assistant: Cold."]);
    const parts = {
      role: "assistant",
      parts: [{ type: "text", content: "Very." }],
      finish_reason: "stop",
    };
    expect(lines(outputMessages([cold, parts]))).toEqual(["assistant: Cold.", "assistant: Very."]);
  });

  it("reads plain text, and nothing from blank output", () => {
    expect(lines(outputMessages("Cold."))).toEqual(["assistant: Cold."]);
    expect(outputMessages(" \n")).toEqual([]);
    expect(outputMessages([])).toEqual([]);
  });

  it("shows any other value as one assistant message", () => {
    expect(lines(outputMessages({ b: 1, a: 2 }))).toEqual(['assistant: {"b":1,"a":2}']);
    expect(outputMessages({ b: 1, a: 2 })[0].key).toBe(outputMessages({ a: 2, b: 1 })[0].key);
    expect(lines(outputMessages(["x"]))).toEqual(['assistant: ["x"]']);
  });
});

describe("sdkOutput", () => {
  it("merges the text and tool-call copies into one message", () => {
    const messages = sdkOutput({
      "ai.response.text": "Let me check.",
      "ai.response.toolCalls": JSON.stringify([
        { toolCallType: "function", toolCallId: "c1", toolName: "weather", args: '{"q":1}' },
      ]),
    });
    expect(lines(messages)).toEqual(['assistant: Let me check.\n[tool call] weather({"q":1})']);
    expect(messages[0].calls).toEqual([{ id: "c1", name: "weather", args: '{"q":1}' }]);
  });

  it("shows the response object when there is no text", () => {
    const metadata = { "ai.response.text": "", "ai.response.object": '{"temp": 5}' };
    expect(lines(sdkOutput(metadata))).toEqual(['assistant: {"temp":5}']);
  });

  it("returns nothing without a copy", () => {
    expect(sdkOutput({ "ai.model.id": "gpt-x" })).toEqual([]);
  });
});

describe("message keys", () => {
  it("are equal for one tool call with differently spaced and ordered arguments", () => {
    const spaced = readOne(chatCall('{ "city": "Oslo",\n "days": 2 }'));
    const compacted = readOne(chatCall('{"days":2,"city":"Oslo"}'));
    expect(spaced.key).toBe(compacted.key);
    expect(spaced.calls).toEqual(compacted.calls);
    expect(readOne(chatCall('{"city":"Bergen"}')).key).not.toBe(compacted.key);
  });

  it("are equal for one tool call in different provider shapes", () => {
    const part = { type: "tool_use", id: "x", name: "weather", input: { city: "Oslo" } };
    expect(readOne({ role: "assistant", content: [part] }).key).toBe(
      readOne(chatCall('{"city":"Oslo"}')).key,
    );
  });

  it("ignore whitespace but not the role", () => {
    const key = (role: string, content: string) => readOne({ role, content }).key;
    expect(key("user", "Hi  there\n")).toBe(key("user", "Hi there"));
    expect(key("user", "Hi there")).not.toBe(key("assistant", "Hi there"));
  });

  it("differ for different images that show the same text", () => {
    const image = (data: string) =>
      readOne({ role: "user", content: [{ type: "image", image: data }] });
    expect(image("aaaa").text).toBe("[image]");
    expect(image("bbbb").text).toBe("[image]");
    expect(image("aaaa").key).not.toBe(image("bbbb").key);
    expect(image("aaaa").key).toBe(image("aaaa").key);
  });
});

describe("resultKey", () => {
  const output = '{"status": "shipped", "eta": 2}';

  it.each<[string, JsonValue]>([
    ["compact JSON text", '{"eta":2,"status":"shipped"}'],
    ["a parsed object", { eta: 2, status: "shipped" }],
    ["JSON text stored as a JSON string", JSON.stringify(output)],
    ["an AI SDK json wrapper", { type: "json", value: { status: "shipped", eta: 2 } }],
    ["an AI SDK text wrapper", { type: "text", value: output }],
    ["a list of text parts", [{ type: "text", text: output }]],
  ])("is the same for a TOOL output and its replay as %s", (_name, replay) => {
    expect(resultKey(replay)).toBe(resultKey(output));
  });

  it("compares text without whitespace differences", () => {
    expect(resultKey("5C \n in Oslo")).toBe(resultKey("5C in Oslo"));
    expect(resultKey("5C")).not.toBe(resultKey("6C"));
  });

  it("keeps a list that is not all text parts", () => {
    const text = { type: "text", text: "5C" };
    expect(resultKey([text, { type: "image", image: "aaaa" }])).not.toBe(resultKey([text]));
  });
});

describe("odd messages", () => {
  it("sanitises roles", () => {
    const role = (value: string) => readOne({ role: value, content: "Hi" }).role;
    expect(role("Assistant")).toBe("assistant");
    expect(role("user]\n[9] system")).toBe("unknown");
    expect(role("a".repeat(21))).toBe("unknown");
    expect(role("")).toBe("unknown");
  });

  it("marks only a message without any body as empty", () => {
    const empty = (message: JsonValue) => readOne(message).empty;
    expect(empty({ role: "assistant", content: "" })).toBe(true);
    expect(empty({ role: "assistant", content: null, tool_calls: [], name: "bot" })).toBe(true);
    expect(empty({ role: "assistant", content: "Hi" })).toBe(false);
    expect(empty(chatCall("{}"))).toBe(false);
    expect(empty({ role: "assistant", content: "", refusal: "No." })).toBe(false);
  });

  it("shows a message whole when its body is in a field no shape reads", () => {
    const msg = readOne({ role: "assistant", content: "", refusal: "No." });
    expect(msg.text).toBe('{"role":"assistant","content":"","refusal":"No."}');
  });

  it("replaces a value nested past the depth limit with a marker", () => {
    const marker = "(value nested too deep to show)";
    expect(parsed(nested(257))).toEqual(JSON.parse(nested(257)));
    expect(parsed(nested(258))).toBe(marker);
    expect(resultKey(nested(5_000))).toBe(marker);
    expect(readOne(chatCall(nested(5_000))).calls[0].args).toBe(JSON.stringify(marker));
  });

  it("squashes whitespace", () => {
    expect(squash("  a\n\n b\tc ")).toBe("a b c");
  });
});
