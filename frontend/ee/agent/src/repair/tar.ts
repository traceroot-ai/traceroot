/**
 * A small POSIX tar reader and writer for repair source transfer.
 *
 * The reader only parses: it never touches the filesystem, so it cannot follow
 * a link or write outside a folder. It understands ustar headers, pax extended
 * ('x') and global ('g') headers and GNU long names ('L'/'K'), which covers
 * GitHub's archives (`git archive`). Anything else is reported as an `other`
 * entry for the caller to refuse.
 *
 * The writer emits ustar entries. A path or link target that does not fit the
 * ustar field goes in a pax header before it, so names of any length or script
 * survive. Nothing in it depends on the host's users, clock or umask.
 */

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

export interface TarLimits {
  maxEntries: number;
  /** The size of the whole uncompressed archive. */
  maxBytes: number;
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

/** The archive is larger than its limit. */
export class TarTooLargeError extends TarFormatError {
  constructor(maxBytes: number) {
    super(`Archive expands to more than ${maxBytes} bytes`);
    this.name = "TarTooLargeError";
  }
}

/**
 * Reads an uncompressed tar as it arrives, in chunks of any size. Each entry's
 * data is copied once, into a buffer of its own size, so the archive itself is
 * never held in memory.
 */
export class TarReader {
  private readonly entries: TarEntry[] = [];
  private readonly globalHeaders: Record<string, string> = {};
  /** pax and GNU records that apply to the next entry. */
  private pending: Record<string, string> = {};
  private readonly header = Buffer.alloc(BLOCK);
  /** What arriving bytes fill: `header`, or the data of the entry it describes. */
  private target = this.header;
  private filled = 0;
  /** Padding still to ignore. */
  private skip = 0;
  private position = 0;
  private received = 0;
  private ended = false;

  constructor(private readonly limits: TarLimits) {}

  push(chunk: Buffer): void {
    this.received += chunk.length;
    if (this.received > this.limits.maxBytes) throw new TarTooLargeError(this.limits.maxBytes);
    let at = 0;
    while (at < chunk.length && !this.ended) {
      let taken: number;
      if (this.skip > 0) {
        taken = Math.min(this.skip, chunk.length - at);
        this.skip -= taken;
      } else {
        taken = chunk.copy(this.target, this.filled, at);
        this.filled += taken;
      }
      at += taken;
      this.position += taken;
      if (this.filled === this.target.length) {
        if (this.target === this.header) this.startEntry();
        else this.finishEntry(this.target);
      }
    }
  }

  /** The entries, once every byte has been pushed. */
  end(): ParsedTar {
    if (this.target !== this.header) {
      throw new TarFormatError(
        `Entry at byte ${this.position - this.filled - BLOCK} runs past the end of the archive`,
      );
    }
    if (!this.ended)
      throw new TarFormatError("Archive has no end-of-archive block; it is cut short");
    return { entries: this.entries, globalHeaders: this.globalHeaders };
  }

  private startEntry(): void {
    const { header } = this;
    if (header.every((byte) => byte === 0)) {
      this.ended = true;
      return;
    }
    verifyChecksum(header, this.position - BLOCK);
    const isMeta = "xgLK".includes(typeflagOf(header));
    const size =
      !isMeta && this.pending.size !== undefined
        ? parseDecimal(this.pending.size, "pax size")
        : octal(header, 124, 12, "size");
    if (size > this.limits.maxBytes) throw new TarTooLargeError(this.limits.maxBytes);
    this.filled = 0;
    if (size === 0) {
      this.finishEntry(Buffer.alloc(0));
    } else {
      // Memory of its own: a small buffer from Node's shared pool would keep the pool's
      // other contents, such as the download's chunks, for as long as the file is held.
      this.target = Buffer.allocUnsafeSlow(size);
    }
  }

  private finishEntry(data: Buffer): void {
    const { header } = this;
    this.target = header;
    this.filled = 0;
    this.skip = paddingLength(data.length);

    const typeflag = typeflagOf(header);
    if (typeflag === "x") {
      this.pending = { ...this.pending, ...parsePax(data) };
      return;
    }
    if (typeflag === "g") {
      Object.assign(this.globalHeaders, parsePax(data));
      return;
    }
    if (typeflag === "L" || typeflag === "K") {
      const value = decode(cstring(data, 0, data.length), "GNU long name");
      this.pending = { ...this.pending, [typeflag === "L" ? "path" : "linkpath"]: value };
      return;
    }

    const name = decode(cstring(header, 0, 100), "name");
    // GNU's own format ("ustar " in the magic) keeps timestamps where POSIX has the prefix.
    const posix = header.toString("latin1", 257, 263) === "ustar\0";
    const prefix = posix ? decode(cstring(header, 345, 155), "prefix") : "";
    const type = entryType(typeflag);
    this.entries.push({
      path: this.pending.path ?? (prefix ? `${prefix}/${name}` : name),
      type,
      typeflag,
      mode: octal(header, 100, 8, "mode") & 0o7777,
      ...(type === "symlink" || type === "hardlink"
        ? { linkpath: this.pending.linkpath ?? decode(cstring(header, 157, 100), "link name") }
        : {}),
      ...(type === "file" ? { data } : {}),
    });
    this.pending = {};
    if (this.entries.length > this.limits.maxEntries) {
      throw new TarFormatError(`Archive has more than ${this.limits.maxEntries} entries`);
    }
  }
}

function typeflagOf(header: Buffer): string {
  return header[156] === 0 ? "0" : String.fromCharCode(header[156]);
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
    const linkpath = isLink ? (entry.linkpath ?? "") : "";
    const name = asciiFallback(entry.path, 100);
    const linkname = asciiFallback(linkpath, 100);
    if (name !== entry.path || linkname !== linkpath) {
      const paxData = encodePax({ path: entry.path, ...(isLink ? { linkpath } : {}) });
      blocks.push(header({ name: "PaxHeader", mode: 0o644, size: paxData.length, typeflag: "x" }));
      blocks.push(padded(paxData));
    }

    const mode =
      entry.type === "directory"
        ? 0o755
        : entry.type === "symlink"
          ? 0o777
          : entry.executable
            ? 0o755
            : 0o644;
    const typeflag = { directory: "5", symlink: "2", hardlink: "1", file: "0" }[entry.type];
    blocks.push(header({ name, mode, size: data.length, typeflag, linkname }));
    if (data.length > 0) blocks.push(data, padding(data.length));
  }
  blocks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(blocks);
}

/**
 * Pack `entries` into consecutive archives of about `maxBytes` each, made one
 * at a time, so a tree can be sent without a second copy of it in memory. A
 * file larger than that gets an archive of its own.
 */
export function* packTarParts(
  entries: readonly PackEntry[],
  maxBytes: number,
): Generator<Buffer, void, undefined> {
  let part: PackEntry[] = [];
  let size = 0;
  for (const entry of entries) {
    const entrySize = BLOCK + (entry.data?.length ?? 0);
    if (part.length > 0 && size + entrySize > maxBytes) {
      yield packTar(part);
      part = [];
      size = 0;
    }
    part.push(entry);
    size += entrySize;
  }
  if (part.length > 0) yield packTar(part);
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

/** `path` as it fits a ustar field: unchanged when short and ASCII; otherwise pax carries the real one. */
function asciiFallback(path: string, length: number): string {
  return path.replace(/[^\x20-\x7e]/g, "_").slice(0, length - 1);
}

function padded(data: Buffer): Buffer {
  return Buffer.concat([data, padding(data.length)]);
}

/** The zero bytes that round `length` up to a whole block. */
function padding(length: number): Buffer {
  return Buffer.alloc(paddingLength(length));
}

function paddingLength(length: number): number {
  return (BLOCK - (length % BLOCK)) % BLOCK;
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
