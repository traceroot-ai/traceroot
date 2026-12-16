/**
 * Small Node programs the host uploads into a repair sandbox and runs there.
 *
 * Each is a self-contained CommonJS file using only Node's standard library,
 * because the sandbox has nothing else we trust. They are uploaded with the
 * byte-checked transfer and write their result to a file the host reads back
 * the same way, so nothing depends on how a provider returns stdout.
 */

/**
 * Canonical manifest of a folder: one JSON line per regular file or symlink,
 * sorted by the UTF-8 bytes of the path. Files carry their SHA-256 and whether
 * they are executable; links carry their target, unread. Directories are left
 * out because extraction creates parents implicitly. The host computes the
 * same lines from what it uploaded (manifest.ts) and compares the digests.
 *
 * Usage: node tree-manifest.cjs <root> <out.json>
 */
export const TREE_MANIFEST_SCRIPT = String.raw`"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const [root, out] = process.argv.slice(2);
const items = [];
function walk(dir, rel) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const relPath = rel === "" ? entry.name : rel + "/" + entry.name;
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      items.push(["symlink", relPath, 0, fs.readlinkSync(full)]);
    } else if (stat.isDirectory()) {
      walk(full, relPath);
    } else if (stat.isFile()) {
      const digest = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      items.push(["file", relPath, (stat.mode & 0o100) ? 1 : 0, digest]);
    } else {
      items.push(["other", relPath, 0, ""]);
    }
  }
}
walk(root, "");
items.sort((a, b) => Buffer.compare(Buffer.from(a[1]), Buffer.from(b[1])));
const hash = crypto.createHash("sha256");
for (const item of items) hash.update(JSON.stringify(item) + "\n");
fs.writeFileSync(out, JSON.stringify({ sha256: hash.digest("hex"), count: items.length }));
`;
