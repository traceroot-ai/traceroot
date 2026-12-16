import { createHash } from "node:crypto";

/** One file or link of a source tree, as the host knows it. */
export interface ManifestItem {
  path: string;
  kind: "file" | "symlink";
  executable: boolean;
  /** SHA-256 of a file's bytes, or a link's target unchanged. */
  digestOrTarget: string;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * The digest of a tree's canonical manifest. It must stay byte-for-byte equal
 * to what TREE_MANIFEST_SCRIPT (sandbox-scripts.ts) computes inside the
 * sandbox: the same JSON lines, sorted by the UTF-8 bytes of the path.
 */
export function manifestDigest(items: readonly ManifestItem[]): { sha256: string; count: number } {
  const lines = items
    .map((item) => [
      item.kind,
      item.path,
      item.kind === "file" && item.executable ? 1 : 0,
      item.digestOrTarget,
    ])
    .sort((a, b) => Buffer.compare(Buffer.from(a[1] as string), Buffer.from(b[1] as string)));
  const hash = createHash("sha256");
  for (const line of lines) hash.update(`${JSON.stringify(line)}\n`);
  return { sha256: hash.digest("hex"), count: lines.length };
}
