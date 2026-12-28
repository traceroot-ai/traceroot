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

/**
 * Per-package digests of the registry-sourced files `npm ci` installed.
 *
 * For each lockfile package resolved from the public registry, the package's
 * tarball is read back from the npm cache (located by its lockfile integrity,
 * which `npm ci` has already enforced) and every file it lists is hashed as
 * installed. The digest covers exactly the registry's files, so it changes if
 * an install script rewrites one, and it ignores what install scripts add
 * (native builds, downloads), which are not byte-reproducible; those are
 * counted as a note. Workspace links are recorded with their targets as a note.
 * A package whose tarball is not in the cache is hashed as a whole folder and
 * named in `uncached`.
 *
 * Usage: node install-digest.cjs <workdir> <npm cache dir> <out.json>
 */
export const INSTALL_DIGEST_SCRIPT = String.raw`"use strict";
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const REGISTRY = "https://registry.npmjs.org/";
const [workdir, cacheDir, out] = process.argv.slice(2);
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

function cachedTarball(integrity) {
  for (const token of String(integrity).trim().split(/\s+/)) {
    const dash = token.indexOf("-");
    if (dash <= 0) continue;
    const algo = token.slice(0, dash);
    const hex = Buffer.from(token.slice(dash + 1).split("?")[0], "base64").toString("hex");
    if (!/^sha(1|256|384|512)$/.test(algo) || hex.length < 8) continue;
    const file = path.join(cacheDir, "_cacache", "content-v2", algo, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function tarballFiles(file) {
  const tar = zlib.gunzipSync(fs.readFileSync(file));
  const names = [];
  let offset = 0;
  let longName = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start, len) => {
      const raw = header.subarray(start, start + len);
      const nul = raw.indexOf(0);
      return (nul === -1 ? raw : raw.subarray(0, nul)).toString("utf8");
    };
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString("utf8"));
      if (match) longName = match[1];
      continue;
    }
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "g") continue;
    const prefix = field(345, 155);
    const name = longName !== null ? longName : prefix ? prefix + "/" + field(0, 100) : field(0, 100);
    longName = null;
    if (type !== "0" && type !== "7") continue;
    const rel = name.split("/").slice(1).filter((s) => s !== "" && s !== ".").join("/");
    if (rel && !rel.split("/").includes("..")) names.push(rel);
  }
  return [...new Set(names)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

function walkFiles(dir, rel, acc) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relPath = rel ? rel + "/" + entry.name : entry.name;
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") walkFiles(path.join(dir, entry.name), relPath, acc);
    } else {
      acc.push(relPath);
    }
  }
  return acc;
}

function hashFile(full) {
  try {
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) return "link:" + fs.readlinkSync(full);
    return stat.isFile() ? sha256(fs.readFileSync(full)) : "not-a-file";
  } catch {
    return "missing";
  }
}

const lock = JSON.parse(fs.readFileSync(path.join(workdir, "package-lock.json"), "utf8"));
const result = { packages: {}, extraFiles: {}, workspaceLinks: {}, uncached: [] };
for (const [key, meta] of Object.entries(lock.packages || {})) {
  if (key === "" || !meta) continue;
  const dir = path.join(workdir, key);
  if (meta.link) {
    try {
      result.workspaceLinks[key] = fs.readlinkSync(dir);
    } catch {
      result.workspaceLinks[key] = null;
    }
    continue;
  }
  if (!/(^|\/)node_modules\//.test(key)) continue;
  if (meta.inBundle && meta.resolved === undefined) continue; // shipped inside its parent
  if (typeof meta.resolved !== "string" || !meta.resolved.startsWith(REGISTRY)) continue;
  if (!fs.existsSync(dir)) {
    result.packages[key] = "absent";
    continue;
  }
  const installed = walkFiles(dir, "", []);
  const tarball = meta.integrity ? cachedTarball(meta.integrity) : null;
  let listed;
  if (tarball) {
    listed = tarballFiles(tarball);
  } else {
    listed = installed.slice().sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    result.uncached.push(key);
  }
  const hash = crypto.createHash("sha256");
  for (const rel of listed) hash.update(JSON.stringify([rel, hashFile(path.join(dir, rel))]) + "\n");
  result.packages[key] = hash.digest("hex");
  const listedSet = new Set(listed);
  const extra = installed.filter((rel) => !listedSet.has(rel)).length;
  if (extra > 0) result.extraFiles[key] = extra;
}
fs.writeFileSync(out, JSON.stringify(result));
`;

/**
 * A listing of a working tree for capturing a repair candidate: one entry per
 * regular file (SHA-256, size, whether any execute bit is set), link (its
 * target, unread) and other entry, sorted by the UTF-8 bytes of the path.
 * Folders named `node_modules` are not entered: they hold installed
 * dependencies, and nothing under them can be part of a candidate. Stops with
 * an error past `maxEntries`.
 *
 * Usage: node tree-list.cjs <root> <out.json> <maxEntries>
 */
export const TREE_LIST_SCRIPT = String.raw`"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const [root, out, maxText] = process.argv.slice(2);
const max = Number(maxText);
const entries = [];
function add(entry) {
  entries.push(entry);
  if (entries.length > max) throw new Error("more than " + max + " entries");
}
function walk(dir, rel) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const relPath = rel === "" ? entry.name : rel + "/" + entry.name;
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      add([relPath, "symlink", fs.readlinkSync(full), 0, 0]);
    } else if (stat.isDirectory()) {
      if (entry.name !== "node_modules") walk(full, relPath);
    } else if (stat.isFile()) {
      const digest = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      add([relPath, "file", digest, stat.size, (stat.mode & 0o111) ? 1 : 0]);
    } else {
      add([relPath, "other", "", 0, 0]);
    }
  }
}
walk(root, "");
entries.sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])));
fs.writeFileSync(out, JSON.stringify({ entries }));
`;
