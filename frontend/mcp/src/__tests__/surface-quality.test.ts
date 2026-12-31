import { REGISTRY } from "@traceroot-ai/tools";
import { describe, expect, it } from "vitest";
import { EXPOSED_TOOLS, EXPOSED_WRITE_TOOLS, SERVER_LOCAL_TOOLS } from "../exposure.js";
import { FEEDBACK_TOOL } from "../feedback.js";
import {
  KEY_ONLY_SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
  WRITE_SERVER_INSTRUCTIONS,
} from "../instructions.js";
import { PARAM_DESCRIPTIONS, WRITE_PARAM_DESCRIPTIONS } from "../param-docs.js";
import { TOOLS, WRITE_TOOLS } from "../server.js";

// What an assistant reads decides whether it calls a tool well. These checks
// hold every exposed tool to the same bar, so adding one cannot quietly lower it.

// Cursor limits a server name plus a tool name to 60 characters, and the server
// is called "traceroot" (9), so leave a little room under 51.
const MAX_NAME_LENGTH = 50;

// Unions are hard for some clients to render and for some models to fill in.
// These are real discriminated unions (a filter per field, a widget spec per
// view) that cannot be flattened, so they are named here; any other tool that
// grows one fails until someone decides it is worth it.
const ALLOWED_UNIONS = new Set([
  "list_traces.filters",
  "run_widget_query.spec",
  "create_widget.spec",
]);

// What a read-only connection lists: the reads, then the ones this server implements.
const readOnlySurface = [...TOOLS, FEEDBACK_TOOL];
// Every tool some connection lists: a connection that can write also has the writes.
const tools = [...TOOLS, ...WRITE_TOOLS, FEEDBACK_TOOL];
const writeNames = new Set<string>(EXPOSED_WRITE_TOOLS);

type Schema = { description?: string } & Record<string, unknown>;
const properties = (tool: (typeof tools)[number]) =>
  Object.entries(tool.inputSchema.properties as Record<string, Schema>);
const hasUnion = (value: unknown): boolean => /"(oneOf|anyOf|allOf)"/.test(JSON.stringify(value));
const surface = (listed: readonly (typeof tools)[number][]) =>
  listed.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    annotations: tool.annotations,
    inputSchema: tool.inputSchema,
  }));

describe("every exposed tool", () => {
  it("is the exposure list, in order, then submit_feedback", () => {
    expect(readOnlySurface.map((tool) => tool.name)).toEqual([...EXPOSED_TOOLS, "submit_feedback"]);
    expect(tools.map((tool) => tool.name)).toEqual([
      ...EXPOSED_TOOLS,
      ...EXPOSED_WRITE_TOOLS,
      "submit_feedback",
    ]);
  });

  it.each(tools.map((tool) => [tool.name, tool] as const))(
    "%s has a short snake_case name and a real description",
    (_, tool) => {
      expect(tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(tool.name.length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
      expect(tool.description.length).toBeGreaterThanOrEqual(40);
    },
  );

  it.each(tools.map((tool) => [tool.name, tool] as const))(
    "%s describes every parameter",
    (_, tool) => {
      const bare = properties(tool)
        .filter(([, schema]) => !schema.description)
        .map(([name]) => name);
      expect(bare).toEqual([]);
    },
  );

  it.each(tools.map((tool) => [tool.name, tool] as const))(
    "%s adds no union type that is not already accepted",
    (_, tool) => {
      const unions = properties(tool)
        .filter(([name, schema]) => hasUnion(schema) && !ALLOWED_UNIONS.has(`${tool.name}.${name}`))
        .map(([name]) => name);
      expect(unions).toEqual([]);
    },
  );

  it("never points the model at a tool this server does not offer", () => {
    // A read is listed to read-only connections too, so it may not name a write.
    const references = tools.flatMap((tool) => {
      const offered = new Set<string>([
        ...EXPOSED_TOOLS,
        ...(writeNames.has(tool.name) ? EXPOSED_WRITE_TOOLS : []),
      ]);
      const unoffered = REGISTRY.map((entry) => entry.name).filter((name) => !offered.has(name));
      const text = `${tool.description}\n${JSON.stringify(tool.inputSchema)}`;
      return unoffered
        .filter((name) => new RegExp(`\\b${name}\\b`).test(text))
        .map((name) => `${tool.name} mentions ${name}`);
    });
    expect(references).toEqual([]);
  });

  it("is a snapshot of the surface, so a change to it is a decision", () => {
    expect(surface(readOnlySurface)).toMatchSnapshot();
  });

  it("is a snapshot of the writes too, which only a connection that can write lists", () => {
    expect(surface(WRITE_TOOLS)).toMatchSnapshot();
  });
});

describe("the write tools", () => {
  it("say what they change: the status change may undo work, the creates only add", () => {
    const hints = Object.fromEntries(WRITE_TOOLS.map((tool) => [tool.name, tool.annotations]));
    expect(hints).toEqual({
      set_signal_status: {
        title: "Set signal status",
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
      create_detector: {
        title: "Create detector",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      create_widget: {
        title: "Create widget",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    });
  });

  it("take no project argument", () => {
    for (const tool of WRITE_TOOLS) {
      expect(Object.keys(tool.inputSchema.properties)).not.toContain("project_id");
      expect(tool.inputSchema.required).not.toContain("project_id");
    }
  });
});

describe("the parameter docs", () => {
  it("only describe params some exposed tool has", () => {
    const used = new Set(tools.flatMap((tool) => properties(tool).map(([name]) => name)));
    const unused = Object.keys(PARAM_DESCRIPTIONS).filter((name) => !used.has(name));
    expect(unused).toEqual([]);
  });

  it("describe only params a write has and the registry leaves bare", () => {
    const problems = EXPOSED_WRITE_TOOLS.flatMap((name) => {
      const params = REGISTRY.find((entry) => entry.name === name)!.inputSchema.properties;
      return Object.keys(WRITE_PARAM_DESCRIPTIONS[name]).flatMap((param) => {
        if (!(param in params)) return [`${name}.${param} is not a param of the tool`];
        if (params[param].description !== undefined) {
          return [`${name}.${param} is already described by the registry`];
        }
        return [];
      });
    });
    expect(problems).toEqual([]);
  });
});

describe("the server instructions", () => {
  const named = (text: string) =>
    // list_* in the instructions is a pattern, not a tool name.
    (text.match(/\b(?:get|list|run|submit|set|create)_[a-z_]+/g) ?? []).filter(
      (name) => !name.endsWith("_"),
    );

  it("name only tools the connection is offered", () => {
    const readOnly = new Set<string>([...EXPOSED_TOOLS, ...SERVER_LOCAL_TOOLS]);
    expect(named(SERVER_INSTRUCTIONS).filter((name) => !readOnly.has(name))).toEqual([]);
    expect(named(KEY_ONLY_SERVER_INSTRUCTIONS).filter((name) => !readOnly.has(name))).toEqual([]);
    const writable = new Set<string>([...readOnly, ...EXPOSED_WRITE_TOOLS]);
    expect(named(WRITE_SERVER_INSTRUCTIONS).filter((name) => !writable.has(name))).toEqual([]);
  });

  it("tell a read-only connection how to make changes, and a writing one to ask first", () => {
    expect(SERVER_INSTRUCTIONS).toContain("they cannot change anything");
    expect(SERVER_INSTRUCTIONS).toContain('reconnect, signing in with "Allow changes" turned on');
    for (const name of EXPOSED_WRITE_TOOLS) expect(WRITE_SERVER_INSTRUCTIONS).toContain(name);
    expect(WRITE_SERVER_INSTRUCTIONS).toMatch(/wait for their yes/);
    expect(WRITE_SERVER_INSTRUCTIONS).toMatch(/Nothing can be deleted/);
  });

  it("point a key-only server's connections to no sign-in", () => {
    expect(KEY_ONLY_SERVER_INSTRUCTIONS).toContain("they cannot change anything");
    expect(KEY_ONLY_SERVER_INSTRUCTIONS).not.toMatch(/Allow changes|signing in/);
  });

  // The instructions name the lists that page and say to narrow any other one
  // instead; a list that pages but goes unnamed would be read as having no next page.
  it("name every list tool that pages", () => {
    const unnamed = tools
      .filter((tool) => tool.name.startsWith("list_"))
      .filter((tool) => properties(tool).some(([name]) => name === "page" || name === "cursor"))
      .map((tool) => tool.name)
      .filter((name) => !new RegExp(`\\b${name}\\b`).test(SERVER_INSTRUCTIONS));
    expect(unnamed).toEqual([]);
  });

  it("are short enough to read on every connection", () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(2000);
    expect(KEY_ONLY_SERVER_INSTRUCTIONS.length).toBeLessThan(2000);
    expect(WRITE_SERVER_INSTRUCTIONS.length).toBeLessThan(2000);
  });
});
