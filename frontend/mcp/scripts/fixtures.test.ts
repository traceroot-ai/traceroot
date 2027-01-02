/**
 * Every fixture the mock rest serves must be a response the public API could
 * send: it is checked against the route's 200 schema in public.json, so a
 * contract change that the fixtures miss fails here, not on the live run.
 */
import { type Schema, Validator } from "@cfworker/json-schema";
import type { RegistryEntry } from "@traceroot-ai/tools";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { exposedEntries, exposedWriteEntries, type ExposedWriteTool } from "../src/exposure.js";
import { FIXTURES, MOCK_PROJECT, WRITE_ANSWERS } from "./mock-rest.js";

const spec = JSON.parse(
  readFileSync(new URL("../../../backend/rest/openapi/public.json", import.meta.url), "utf8"),
) as {
  paths: Record<
    string,
    Record<
      string,
      { responses: { "200"?: { content: { "application/json": { schema: Schema } } } } }
    >
  >;
  components: Record<string, unknown>;
};

/** A key a schema does not declare is an error: the API's response models drop undeclared keys. */
function closeObjects(node: unknown): void {
  if (node === null || typeof node !== "object") return;
  const schema = node as Record<string, unknown>;
  if (schema.properties && schema.additionalProperties === undefined) {
    schema.additionalProperties = false;
  }
  Object.values(schema).forEach(closeObjects);
}
closeObjects(spec);

/** Where `body` breaks the route's 200 schema; empty when the API could send it. */
function contractErrors(entry: RegistryEntry, body: unknown): string[] {
  const ok = spec.paths[entry.path]?.[entry.method]?.responses["200"];
  expect(ok, `${entry.method} ${entry.path} has no 200 in public.json`).toBeDefined();
  // The components ride along so the schema's `#/components/...` refs resolve.
  const schema = { ...ok!.content["application/json"].schema, components: spec.components };
  const { errors } = new Validator(schema, "2020-12").validate(body);
  return errors.map((e) => `${e.instanceLocation}: ${e.error}`);
}

describe("fixtures match the public API contract", () => {
  it.each(exposedEntries().map((entry) => [entry.name, entry] as const))("%s", (name, entry) => {
    expect(contractErrors(entry, FIXTURES[name as keyof typeof FIXTURES]())).toEqual([]);
  });
});

describe("write answers match the public API contract", () => {
  // A request each write could get, and the path params it would carry.
  const requests: Record<ExposedWriteTool, [Record<string, unknown>, Record<string, string>]> = {
    set_signal_status: [
      { project_id: MOCK_PROJECT, status: "resolved", reason: "fixed_elsewhere" },
      { signal_id: "signal-001" },
    ],
    create_detector: [{ project_id: MOCK_PROJECT, name: "Parity check", template: "failure" }, {}],
    create_widget: [
      { project_id: MOCK_PROJECT, dashboard_id: "dashboard-001", title: "t", type: "query" },
      {},
    ],
  };

  it.each(exposedWriteEntries().map((entry) => [entry.name, entry] as const))(
    "%s",
    (name, entry) => {
      const write = name as ExposedWriteTool;
      expect(contractErrors(entry, WRITE_ANSWERS[write](...requests[write]))).toEqual([]);
    },
  );
});
