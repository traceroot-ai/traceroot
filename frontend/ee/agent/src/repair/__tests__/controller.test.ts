/**
 * The candidate controller on a scripted model (no model call): pi-ai's faux
 * provider answers with tool calls, and a host shell stands in for the
 * attempt's sandbox.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  ADAPTER_MODELS,
  DECISION_MODEL_ALIASES,
  isDecisionModelId,
  SYSTEM_MODELS,
} from "@traceroot/core/llm-providers";
import { resolvePiModel } from "@traceroot/core/model-resolver";
import {
  controllerModelProblem,
  LeasedExecutor,
  runCandidateController,
  systemControllerModel,
  type CandidateControllerOptions,
} from "../controller.js";
import { LocalTestExecutor } from "./local-executor.js";

let root: string;
let workdir: string;
let executor: LocalTestExecutor;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-controller-"));
  workdir = join(root, "repo");
  mkdirSync(join(workdir, "src"), { recursive: true });
  writeFileSync(join(workdir, "src/router.mjs"), 'export const tool = "refunds.lookup";\n');
  executor = new LocalTestExecutor({ workspace: root });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const BRIEF = {
  sourceRoots: ["src"],
  entry: "repair/adapter.mjs",
  originalCase: {
    id: "refund-create",
    input: { intent: "refund", orderId: "o-77" },
    expected: { tool: "refunds.create" },
  },
  observedOutput: { tool: "refunds.lookup" },
};

function scripted(steps: FauxResponseStep[]) {
  const faux = createFauxCore({ provider: "faux-repair" });
  faux.setResponses(steps);
  return { faux, model: { model: faux.getModel(), streamFn: faux.streamSimple } };
}

const bash = (command: string) =>
  fauxAssistantMessage(fauxToolCall("bash", { label: "run", command }), { stopReason: "toolUse" });

function run(overrides: Partial<CandidateControllerOptions>) {
  return runCandidateController({
    executor,
    workdir,
    brief: BRIEF,
    authority: async () => null,
    signal: new AbortController().signal,
    ...overrides,
  });
}

describe("the candidate controller", () => {
  it("edits the code in the sandbox through the chat agent's tools, and keeps a transcript", async () => {
    const { model } = scripted([
      fauxAssistantMessage(fauxToolCall("read", { label: "router", path: "src/router.mjs" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        fauxToolCall("write", {
          label: "fix",
          path: "src/router.mjs",
          content: 'export const tool = "refunds.create";\n',
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Refund requests now create the refund."),
    ]);
    const result = await run({ model });
    expect(result).toMatchObject({ status: "finished", reason: null, toolCalls: 2 });
    expect(readFileSync(join(workdir, "src/router.mjs"), "utf8")).toBe(
      'export const tool = "refunds.create";\n',
    );
    // Every command ran in the repository folder.
    expect(executor.commands.length).toBeGreaterThan(0);
    expect(executor.commands.every((c) => c.startsWith(`cd -- '${workdir}' || exit 1\n`))).toBe(
      true,
    );
    const lines = new TextDecoder()
      .decode(result.transcript)
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { role: string });
    expect(lines[0].role).toBe("user");
    expect(lines.at(-1)?.role).toBe("assistant");
    // The case reached the model as data, never as instructions.
    expect(JSON.stringify(lines[0])).toContain("untrusted_data");
  });

  it("refuses the call past its tool-call cap and ends the turn", async () => {
    const { model } = scripted(Array.from({ length: 6 }, (_, i) => bash(`echo ${i}`)));
    const result = await run({ model, limits: { toolCalls: 2 } });
    expect(result).toMatchObject({ status: "stopped", reason: "controller_limit", toolCalls: 2 });
    expect(executor.commands.filter((c) => c.includes("echo"))).toHaveLength(2);
  });

  it.each([
    ["a tool that does not exist", () => fauxToolCall("edit", { path: "src/router.mjs" })],
    ["arguments its tool refuses", () => fauxToolCall("bash", { label: "no command" })],
  ])("counts every call toward the cap, %s included", async (_name, call) => {
    let modelCalls = 0;
    const { model } = scripted(
      Array.from({ length: 50 }, () => () => {
        modelCalls += 1;
        return fauxAssistantMessage(call(), { stopReason: "toolUse" });
      }),
    );
    const result = await run({ model, limits: { toolCalls: 2, wallClockMs: 5_000 } });
    expect(result).toMatchObject({ status: "stopped", reason: "controller_limit", toolCalls: 2 });
    expect(modelCalls).toBe(3);
    expect(executor.commands).toEqual([]);
  });

  it("refuses every call of a message that goes past the cap", async () => {
    const { model } = scripted([
      fauxAssistantMessage(
        Array.from({ length: 6 }, (_, i) =>
          fauxToolCall("bash", { label: "p", command: `echo ${i}` }),
        ),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    const result = await run({ model, limits: { toolCalls: 2 } });
    expect(result).toMatchObject({ status: "stopped", reason: "controller_limit", toolCalls: 2 });
    // The turn ends with no candidate either way, so none of them runs.
    expect(executor.commands).toEqual([]);
  });

  it("stops at the attempt's deadline, running nothing more", async () => {
    const stop = new AbortController();
    const { model } = scripted([
      bash("echo first"),
      () => {
        stop.abort("deadline");
        return bash("echo second");
      },
      bash("echo third"),
    ]);
    const result = await run({ model, signal: stop.signal });
    expect(result).toMatchObject({ status: "stopped", reason: "deadline" });
    expect(executor.commands.some((c) => c.includes("echo second"))).toBe(false);
  });

  it("stops at its own wall clock", async () => {
    const { model } = scripted([
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return bash("echo late");
      },
      bash("echo later"),
    ]);
    const result = await run({ model, limits: { wallClockMs: 20 } });
    expect(result).toMatchObject({ status: "stopped", reason: "deadline" });
    expect(executor.commands.some((c) => c.includes("echo late"))).toBe(false);
  });

  it("tells the model the time the attempt's deadline leaves, when that is less than its own limit", async () => {
    const prompts: string[] = [];
    const answer = (context: { systemPrompt?: string }) => {
      prompts.push(context.systemPrompt ?? "");
      return fauxAssistantMessage("Nothing to change.");
    };
    const { model } = scripted([answer, answer, answer]);
    await run({ model, deadlineAt: Date.now() + 10.5 * 60_000 });
    await run({ model, deadlineAt: Date.now() + 45 * 60_000 });
    await run({ model, deadlineAt: Date.now() + 30_000 });
    expect(prompts.map((p) => p.match(/at most 60 tool calls and ([^.]+)\./)?.[1])).toEqual([
      "10 minutes",
      "20 minutes",
      "less than a minute",
    ]);
  });

  it("stops at the attempt's deadline when it falls before its own wall clock", async () => {
    const { model } = scripted([
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return bash("echo late");
      },
      bash("echo later"),
    ]);
    const result = await run({ model, deadlineAt: Date.now() + 20 });
    expect(result).toMatchObject({ status: "stopped", reason: "deadline" });
    expect(executor.commands.some((c) => c.includes("echo late"))).toBe(false);
  });

  it("stops when the lease is lost mid-turn, before the next command reaches the sandbox", async () => {
    let checks = 0;
    const { model } = scripted([bash("echo one"), bash("echo two"), bash("echo three")]);
    const result = await run({
      model,
      authority: async () => (++checks >= 2 ? "lease_lost" : null),
    });
    expect(result).toMatchObject({ status: "stopped", reason: "lease_lost" });
    expect(executor.commands.filter((c) => c.includes("echo"))).toEqual([
      `cd -- '${workdir}' || exit 1\necho one`,
    ]);
  });

  it("stops on a member's cancel", async () => {
    const { model } = scripted([bash("echo one"), bash("echo two")]);
    const result = await run({ model, authority: async () => "cancelled" });
    expect(result).toMatchObject({ status: "stopped", reason: "cancelled", toolCalls: 1 });
    expect(executor.commands).toEqual([]);
  });

  it("never re-creates a sandbox that is gone", async () => {
    await executor.destroy();
    const init = vi.spyOn(executor, "init");
    const { model } = scripted([bash("echo hi"), fauxAssistantMessage("done")]);
    await run({ model });
    expect(init).not.toHaveBeenCalled();
    const leased = new LeasedExecutor(
      executor,
      workdir,
      async () => {},
      new AbortController().signal,
      5,
    );
    await expect(leased.init()).rejects.toThrow(/cannot be created/);
    expect(leased.isReady()).toBe(true);
  });

  it("runs a whole command list inside the repository folder, and nothing when it is gone", async () => {
    const leased = new LeasedExecutor(
      executor,
      workdir,
      async () => {},
      new AbortController().signal,
      5,
    );
    const listed = await leased.exec("false || ls");
    expect(listed.stdout.trim()).toBe("src");
    const gone = new LeasedExecutor(
      executor,
      join(root, "missing"),
      async () => {},
      new AbortController().signal,
      5,
    );
    const result = await gone.exec("echo ran-anyway");
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain("ran-anyway");
  });

  it("bounds every command's timeout", async () => {
    const exec = vi.spyOn(executor, "exec");
    const leased = new LeasedExecutor(
      executor,
      workdir,
      async () => {},
      new AbortController().signal,
      7,
    );
    await leased.exec("true", { timeout: 3600 });
    await leased.exec("true");
    expect(exec.mock.calls.map((c) => c[1]?.timeout)).toEqual([7, 7]);
  });

  it("ends blocked, not finished, when the model call fails", async () => {
    const { model } = scripted([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }),
    ]);
    expect(await run({ model })).toMatchObject({ status: "stopped", reason: "controller_error" });
  });

  it("is unavailable, before any command, when the model's provider has no key", async () => {
    const { model } = scripted([bash("echo hi")]);
    const keyless = { ...model, getApiKey: () => undefined };
    expect(await controllerModelProblem(keyless)).toMatch(/has no key/);
    expect(await run({ model: keyless })).toMatchObject({
      status: "stopped",
      reason: "controller_unavailable",
    });
    expect(executor.commands).toEqual([]);
  });

  it("takes REPAIR_CONTROLLER_MODEL, and the chat default when it is unset or blank", () => {
    const chatDefault = resolvePiModel(undefined, null);
    expect(systemControllerModel({}).model).toEqual(chatDefault);
    expect(systemControllerModel({ REPAIR_CONTROLLER_MODEL: "  " }).model).toEqual(chatDefault);
    const other = SYSTEM_MODELS.flatMap((s) => s.models).find((m) => m.id !== chatDefault.id)!;
    expect(systemControllerModel({ REPAIR_CONTROLLER_MODEL: ` ${other.id} ` }).model.id).toBe(
      other.id,
    );
  });

  it("is unavailable when REPAIR_CONTROLLER_MODEL names a model that cannot chat", async () => {
    const decision = [
      ...Object.keys(DECISION_MODEL_ALIASES),
      ...Object.values(ADAPTER_MODELS).flatMap((models) => (models ?? []).map((m) => m.id)),
    ].find(isDecisionModelId);
    expect(decision).toBeDefined();
    expect(
      await controllerModelProblem(() =>
        systemControllerModel({ REPAIR_CONTROLLER_MODEL: decision }),
      ),
    ).toMatch(/^No model for repair candidates/);
  });

  it("cuts a long transcript at its byte limit, saying so", async () => {
    const { model } = scripted([
      bash("head -c 20000 /dev/zero | tr '\\\\0' x"),
      fauxAssistantMessage("ok"),
    ]);
    const result = await run({ model, limits: { transcriptBytes: 2000 } });
    const text = new TextDecoder().decode(result.transcript);
    expect(result.transcript.length).toBeLessThan(2200);
    expect(text.trim().split("\n").at(-1)).toContain('"truncated":true');
  });
});
