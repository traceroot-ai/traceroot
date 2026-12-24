import { describe, expect, it } from "vitest";
import type { ModelCall } from "../threads.js";
import { ToolLedger, type ToolRun } from "../tool-ledger.js";

const call = (fields: Partial<ModelCall>): ModelCall => ({
  name: "lookup",
  args: "{}",
  span: 1,
  thread: 1,
  ...fields,
});
const run = (fields: Partial<ToolRun>): ToolRun => ({
  span: 5,
  names: ["lookup"],
  insideTool: false,
  ...fields,
});

describe("ToolLedger", () => {
  it("matches by id, then name and arguments, then name", () => {
    const first = call({ id: "a", args: '{"id":1}' });
    const second = call({ id: "b", args: '{"id":2}' });
    const third = call({ id: "c", args: '{"id":3}' });
    const ledger = new ToolLedger([first, second, third]);
    expect(ledger.answer(run({ id: "c", args: { id: 1 } }))).toEqual({ call: third, how: "id" });
    expect(ledger.answer(run({ args: { id: 2 } }))).toEqual({ call: second, how: "name-and-args" });
    expect(ledger.answer(run({ args: { id: 9 } }))).toEqual({ call: first, how: "name" });
    expect(ledger.answer(run({ args: { id: 1 } }))).toBeUndefined();
  });

  it("gives a run whose id was reused the open call, and a retry the last one", () => {
    const first = call({ id: "call_0" });
    const second = call({ id: "call_0", span: 3 });
    const ledger = new ToolLedger([first, second]);
    const calls = [1, 2, 3].map(() => ledger.answer(run({ id: "call_0" }))?.call);
    expect(calls[0]).toBe(first);
    expect(calls[1]).toBe(second);
    expect(calls[2]).toBe(second);
  });

  it("compares a replay with the last run of a retried call", () => {
    const ledger = new ToolLedger([call({ id: "a" })]);
    ledger.answer(run({ id: "a", result: "timeout" }));
    ledger.answer(run({ id: "a", result: "5C" }));
    expect(ledger.compareReplay([{ id: "a", key: "5C" }], 1)).toBe("same");
    expect(ledger.compareReplay([{ id: "a", key: "timeout" }], 1)).toBe("differs");
    expect(ledger.compareReplay([{ id: "z", key: "5C" }], 1)).toBe("unknown");
  });
});
