import { describe, expect, it } from "vitest";
import { Threads } from "../threads.js";
import { inputMessages, type Msg } from "../transcript-messages.js";

/** Messages from `role: text` strings. */
function msgs(...texts: string[]): Msg[] {
  const input = inputMessages(
    texts.map((text) => {
      const [role, content] = text.split(": ");
      return { role, content };
    }),
  );
  if (!input) throw new Error("not messages");
  return input.messages;
}

const newTexts = (threads: Threads, span: number, messages: Msg[]) =>
  threads.recordInput(span, messages, []).newMessages.map(({ msg }) => msg.text);

describe("Threads", () => {
  it("knows each span's thread, and an output joins its input's", () => {
    const threads = new Threads();
    threads.recordInput(1, msgs("user: a"), []);
    threads.recordInput(2, msgs("user: b"), []);
    expect(threads.recordOutput(1, msgs("assistant: x"), 1)).toBe(1);
    // Span 3's input was read from span 2.
    expect(threads.recordOutput(3, msgs("assistant: y"), 2)).toBe(2);
    // Span 4's input was never recorded.
    expect(threads.recordOutput(4, msgs("assistant: z"), 4)).toBe(3);
    expect([1, 2, 3, 4, 5].map((span) => threads.threadOf(span))).toEqual([1, 2, 2, 3, undefined]);
    expect(threads.count).toBe(3);
  });

  it("keeps the tool calls each output made, not those an input replays", () => {
    const threads = new Threads();
    const asked = inputMessages([
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "f", input: { a: 1 } }] },
    ]);
    if (!asked) throw new Error("not messages");
    threads.recordInput(1, msgs("user: a"), []);
    threads.recordOutput(1, asked.messages, 1);
    threads.recordInput(2, [...msgs("user: a"), ...asked.messages], []);
    expect(threads.calls).toEqual([{ id: "c1", name: "f", args: '{"a":1}', span: 1, thread: 1 }]);
  });

  it("returns the tools offered only when they change", () => {
    const threads = new Threads();
    const offer = (span: number, tools: string[]) =>
      threads.recordInput(span, msgs("user: a"), tools).newTools;
    expect(offer(1, ["f", "g"])).toBe("f\ng");
    expect(offer(2, ["f", "g"])).toBeUndefined();
    expect(offer(3, [])).toBeUndefined();
    expect(offer(4, ["f"])).toBe("f");
  });

  it("compares a new input with the last conversation only", () => {
    const threads = new Threads();
    threads.recordInput(1, msgs("user: a", "user: b", "user: c"), []);
    expect(newTexts(threads, 2, msgs("user: b", "user: c"))).toEqual([]);
    // "a" left the conversation with the window, so it is new when it returns.
    expect(newTexts(threads, 3, msgs("user: b", "user: c", "user: a"))).toEqual(["a"]);
    expect(threads.count).toBe(1);
  });

  it("tries a bounded number of places for the start of a run", () => {
    const repeats = (n: number) => Array.from({ length: n }, () => "user: a");
    const joins = (n: number) => {
      const threads = new Threads();
      threads.recordInput(1, msgs("system: s", ...repeats(n), "user: b"), []);
      threads.recordInput(2, msgs("user: a", "user: b"), []);
      return threads.count === 1;
    };
    expect(joins(32)).toBe(true);
    expect(joins(33)).toBe(false);
  });
});
