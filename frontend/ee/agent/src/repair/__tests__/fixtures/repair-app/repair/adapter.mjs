// The repair adapter: reads one JSON case input from the file named by the first
// argument and writes the agent's routing decision as one JSON document. No model
// call: routing is deterministic.
import { readFileSync } from "node:fs";
import process from "node:process";
import { route } from "../src/router.mjs";

const input = JSON.parse(readFileSync(process.argv[2], "utf8"));
process.stdout.write(JSON.stringify(route(input)));
