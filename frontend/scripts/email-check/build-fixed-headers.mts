import { writeFile } from "node:fs/promises";
import { fixedHeaderPath, fixedHeaders } from "../../packages/core/src/lib/email/fixed-headers.ts";
import { renderHeaderPng } from "../../packages/core/src/lib/email/header-png.ts";

for (const header of Object.values(fixedHeaders)) {
  const path = fixedHeaderPath(header);
  if (!path) throw new Error("Unregistered campaign header");
  await writeFile(path, await renderHeaderPng(header));
}
