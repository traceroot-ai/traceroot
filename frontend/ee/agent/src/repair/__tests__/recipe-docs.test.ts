/**
 * The repair recipe page (docs/evals/repair-recipe.mdx) is the contract a
 * repository follows, so its examples must pass the checks they describe: the
 * recipe config parses, the gate workflow passes the start check with it, and
 * the harness digest, npm flags and sandbox Node it names are the agent's own.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { REPAIR_NODE_VERSION } from "../../executors/repair-profile.js";
import { CURRENT_HARNESS_VERSION, HARNESS_ALLOWLIST } from "../harness-allowlist.js";
import { ALLOWED_NPM_CI_FLAGS, parseRecipeConfig } from "../recipe.js";
import { checkGateWorkflow } from "../workflow-check.js";

const PAGE = readFileSync(
  resolve(__dirname, "../../../../../../docs/evals/repair-recipe.mdx"),
  "utf8",
);

/** The body of the page's one fenced block whose info string is `<lang> <title>`. */
function block(lang: string, title: string): string {
  const fence = `\`\`\`${lang} ${title}\n`;
  const start = PAGE.indexOf(fence);
  expect(start, `${lang} ${title} block`).toBeGreaterThanOrEqual(0);
  const body = start + fence.length;
  return PAGE.slice(body, PAGE.indexOf("\n```", body) + 1);
}

const recipe = parseRecipeConfig(Buffer.from(block("json", ".traceroot/repair.json")));
const gate = block("yaml", ".github/workflows/repair-gate.yml");

describe("the repair recipe page", () => {
  it("shows a recipe config the agent parses", () => {
    expect(recipe.workflow).toBe(".github/workflows/repair-gate.yml");
    expect(recipe.requiredCheck).toBe("TraceRoot repair gate");
  });

  it("shows a gate workflow the start check accepts with that recipe", () => {
    const result = checkGateWorkflow({
      gate: { path: recipe.workflow, text: gate },
      others: [],
      recipe,
      sandboxNode: REPAIR_NODE_VERSION,
      baseRef: "main",
      rootNames: [
        ".github",
        ".traceroot",
        "evals",
        "package.json",
        "package-lock.json",
        "repair",
        "src",
      ],
    });
    expect(result).toMatchObject({ ok: true, jobName: recipe.requiredCheck });
  });

  it("names the sandbox's exact Node, the current harness's digest and every npm ci flag", () => {
    expect(gate).toContain(`node-version: "${REPAIR_NODE_VERSION}"`);
    expect(PAGE).toContain(`(\`${REPAIR_NODE_VERSION}\` today)`);
    const harness = HARNESS_ALLOWLIST[CURRENT_HARNESS_VERSION];
    expect(PAGE).toContain(
      `| ${harness.version} | \`repair-harness-v${harness.version}.eval.ts\` | \`${harness.sha256}\` |`,
    );
    expect(PAGE).toContain(`${harness.sha256}  evals/repair-harness-v${harness.version}.eval.ts`);
    for (const flag of ALLOWED_NPM_CI_FLAGS) expect(PAGE).toContain(`\`${flag}\``);
  });
});
