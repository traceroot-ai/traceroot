/**
 * A small POSIX tar reader and writer for repair source transfer.
 *
 * The reader only parses: it never touches the filesystem, so it cannot follow
 * a link or write outside a folder. It understands ustar headers, pax extended
 * ('x') and global ('g') headers and GNU long names ('L'/'K'), which covers
 * GitHub's archives (`git archive`). Anything else is reported as an `other`
 * entry for the caller to refuse.
 *
 * The writer emits ustar entries, each preceded by a pax header carrying its
 * path (and link target), so names of any length or script survive. Nothing in
 * it depends on the host's users, clock or umask.
 */
import { gunzipSync } from "node:zlib";

const BLOCK = 512;
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export type TarEntryType = "file" | "directory" | "symlink" | "hardlink" | "other";

export interface TarEntry {
  /** The path as stored (pax `path` wins over the header), not yet validated. */
  path: string;
  type: TarEntryType;
  /** The raw typeflag, for error messages. */
  typeflag: string;
  mode: number;
  /** Link target for symlinks and hard links, unchanged. */
  linkpath?: string;
  /** File contents; absent for everything but files. */
  data?: Buffer;
}

export interface ParsedTar {
  entries: TarEntry[];
  /** Records from pax global headers; GitHub archives put the commit in `comment`. */
  globalHeaders: Record<string, string>;
}

export class TarFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarFormatError";
  }
}

/** Gunzip with a hard cap on the output, so a small archive cannot expand without bound. */
export function gunzipBounded(gz: Buffer, maxBytes: number): Buffer {
  try {
    return gunzipSync(gz, { maxOutputLength: maxBytes });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
      throw new TarFormatError(`Archive expands to more than ${maxBytes} bytes`);
    }
    throw new TarFormatError(`Archive is not valid gzip: ${(error as Error).message}`);
  }
}

/** Parse an uncompressed tar archive held in memory. */
export function parseTar(archive: Buffer, limits: { maxEntries: number }): ParsedTar {
  const entries: TarEntry[] = [];
  const globalHeaders: Record<string, string> = {};
  let pending: Record<string, string> = {};
  let offset = 0;

  while (offset + BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    verifyChecksum(header, offset);

    const typeflag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const isMeta = typeflag === "x" || typeflag === "g" || typeflag === "L" || typeflag === "K";
    const size =
      !isMeta && pending.size !== undefined
        ? parseDecimal(pending.size, "pax size")
        : octal(header, 124, 12, "size");
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > archive.length) {
      throw new TarFormatError(`Entry at byte ${offset} runs past the end of the archive`);
    }
    const data = archive.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (typeflag === "x") {
      pending = { ...pending, ...parsePax(data) };
      continue;
    }
    if (typeflag === "g") {
      Object.assign(globalHeaders, parsePax(data));
      continue;
    }
    if (typeflag === "L" || typeflag === "K") {
      const value = decode(cstring(data, 0, data.length), "GNU long name");
      pending = { ...pending, [typeflag === "L" ? "path" : "linkpath"]: value };
      continue;
    }

    const magic = header.subarray(257, 263).toString("latin1");
    const name = decode(cstring(header, 0, 100), "name");
    const prefix = magic.startsWith("ustar") ? decode(cstring(header, 345, 155), "prefix") : "";
    const path = pending.path ?? (prefix ? `${prefix}/${name}` : name);
    const linkpath = pending.linkpath ?? decode(cstring(header, 157, 100), "link name");
    const type = entryType(typeflag);
    entries.push({
      path,
      type,
      typeflag,
      mode: octal(header, 100, 8, "mode") & 0o7777,
      ...(type === "symlink" || type === "hardlink" ? { linkpath } : {}),
      // A view into the archive, not a copy: the archive is already in memory.
      ...(type === "file" ? { data } : {}),
    });
    pending = {};
    if (entries.length > limits.maxEntries) {
      throw new TarFormatError(`Archive has more than ${limits.maxEntries} entries`);
    }
  }
  return { entries, globalHeaders };
}

function entryType(typeflag: string): TarEntryType {
  switch (typeflag) {
    case "0":
    case "7":
      return "file";
    case "5":
      return "directory";
    case "2":
      return "symlink";
    case "1":
      return "hardlink";
    default:
      return "other";
  }
}

function verifyChecksum(header: Buffer, offset: number): void {
  const stored = octal(header, 148, 8, "checksum");
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : header[i];
  if (sum !== stored) throw new TarFormatError(`Bad header checksum at byte ${offset}`);
}

function octal(header: Buffer, start: number, length: number, field: string): number {
  const raw = header.subarray(start, start + length);
  if (raw[0] & 0x80) throw new TarFormatError(`Unsupported base-256 ${field}`);
  const text = raw.toString("latin1").replace(/\0.*$/s, "").trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text))
    throw new TarFormatError(`Bad octal ${field}: ${JSON.stringify(text)}`);
  const value = parseInt(text, 8);
  if (!Number.isSafeInteger(value)) throw new TarFormatError(`Oversized ${field}`);
  return value;
}

function parseDecimal(text: string, field: string): number {
  if (!/^\d+$/.test(text)) throw new TarFormatError(`Bad ${field}: ${JSON.stringify(text)}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new TarFormatError(`Oversized ${field}`);
  return value;
}

function cstring(buf: Buffer, start: number, length: number): Buffer {
  const field = buf.subarray(start, start + length);
  const nul = field.indexOf(0);
  return nul === -1 ? field : field.subarray(0, nul);
}

function decode(bytes: Buffer, field: string): string {
  try {
    return textDecoder.decode(bytes);
  } catch {
    throw new TarFormatError(`The ${field} of an entry is not valid UTF-8`);
  }
}

/** The pax keys this reader uses. */
const PAX_KEYS = new Set(["path", "linkpath", "size", "comment"]);

/** pax records: "<length> <key>=<value>\n", length counting the whole record. */
function parsePax(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let at = 0;
  while (at < data.length) {
    if (data[at] === 0) break;
    const space = data.indexOf(0x20, at);
    if (space === -1) throw new TarFormatError("Malformed pax record");
    const length = parseDecimal(data.subarray(at, space).toString("latin1"), "pax record length");
    const end = at + length;
    if (length <= space - at + 1 || end > data.length || data[end - 1] !== 0x0a) {
      throw new TarFormatError("Malformed pax record");
    }
    const record = data.subarray(space + 1, end - 1);
    const eq = record.indexOf(0x3d);
    if (eq <= 0) throw new TarFormatError("Malformed pax record");
    const key = record.subarray(0, eq).toString("latin1");
    // Values of other keys (extended attributes, vendor records) may be binary
    // and are not used; only the keys read below must be valid UTF-8.
    if (PAX_KEYS.has(key)) records[key] = decode(record.subarray(eq + 1), `pax ${key}`);
    at = end;
  }
  return records;
}

/** An entry to write. Paths are relative and already validated by the caller. */
export interface PackEntry {
  path: string;
  /** `hardlink` exists so tests can build archives the source reader must refuse. */
  type: "file" | "directory" | "symlink" | "hardlink";
  /** Only the executable bit of a file is kept; directories are 0755, links 0777. */
  executable?: boolean;
  data?: Buffer;
  linkpath?: string;
}

/** A fixed timestamp (2000-01-01), so the same tree always packs to the same bytes. */
const PACK_MTIME = 946_684_800;

/** Pack `entries` into an uncompressed tar archive. */
export function packTar(entries: readonly PackEntry[], options: { comment?: string } = {}): Buffer {
  const blocks: Buffer[] = [];
  if (options.comment !== undefined) {
    // A pax global header, as `git archive` writes the commit id.
    const globalData = encodePax({ comment: options.comment });
    blocks.push(
      header({ name: "pax_global_header", mode: 0o666, size: globalData.length, typeflag: "g" }),
    );
    blocks.push(padded(globalData));
  }
  for (const entry of entries) {
    const data = entry.type === "file" ? (entry.data ?? Buffer.alloc(0)) : Buffer.alloc(0);
    const isLink = entry.type === "symlink" || entry.type === "hardlink";
    const pax: Record<string, string> = { path: entry.path };
    if (isLink) pax.linkpath = entry.linkpath ?? "";
    const paxData = encodePax(pax);
    blocks.push(header({ name: "PaxHeader", mode: 0o644, size: paxData.length, typeflag: "x" }));
    blocks.push(padded(paxData));

    const mode =
      entry.type === "directory"
        ? 0o755
        : entry.type === "symlink"
          ? 0o777
          : entry.executable
            ? 0o755
            : 0o644;
    const typeflag = { directory: "5", symlink: "2", hardlink: "1", file: "0" }[entry.type];
    blocks.push(
      header({
        name: asciiFallback(entry.path, 100),
        mode,
        size: data.length,
        typeflag,
        linkname: isLink ? asciiFallback(entry.linkpath ?? "", 100) : "",
      }),
    );
    if (data.length > 0) blocks.push(data, padding(data.length));
  }
  blocks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(blocks);
}

function encodePax(records: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [key, value] of Object.entries(records)) {
    const body = Buffer.from(` ${key}=${value}\n`, "utf8");
    let length = body.length + 1;
    while (String(length).length + body.length !== length) length += 1;
    parts.push(Buffer.concat([Buffer.from(String(length), "latin1"), body]));
  }
  return Buffer.concat(parts);
}

/** The ustar name field is a fallback only (pax carries the real path); keep it ASCII and short. */
function asciiFallback(path: string, length: number): string {
  return path.replace(/[^\x20-\x7e]/g, "_").slice(0, length - 1);
}

function padded(data: Buffer): Buffer {
  return Buffer.concat([data, padding(data.length)]);
}

/** The zero bytes that round `length` up to a whole block. */
function padding(length: number): Buffer {
  return Buffer.alloc((BLOCK - (length % BLOCK)) % BLOCK);
}

function header(fields: {
  name: string;
  mode: number;
  size: number;
  typeflag: string;
  linkname?: string;
}): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(fields.name, 0, 100, "latin1");
  block.write(octalField(fields.mode, 8), 100, "latin1");
  block.write(octalField(0, 8), 108, "latin1");
  block.write(octalField(0, 8), 116, "latin1");
  block.write(octalField(fields.size, 12), 124, "latin1");
  block.write(octalField(PACK_MTIME, 12), 136, "latin1");
  block.fill(0x20, 148, 156);
  block.write(fields.typeflag, 156, "latin1");
  block.write(fields.linkname ?? "", 157, 100, "latin1");
  block.write("ustar\u000000", 257, "latin1");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\u0000 `, 148, "latin1");
  return block;
}

function octalField(value: number, length: number): string {
  const text = value.toString(8);
  if (text.length > length - 1) throw new TarFormatError(`Value ${value} does not fit a tar field`);
  return `${text.padStart(length - 1, "0")}\u0000`;
}
