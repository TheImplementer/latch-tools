// -----------------------------------------------------------------------
// Reads RAR archives, with the official UnRAR code compiled to WebAssembly.
//
// Only the compiled module is used from node-unrar-js. Its own wrapper loads
// the whole archive into memory, gives up at the first damaged file and can't
// follow an archive that is split into parts. This driver reads the archive a
// piece at a time, carries on past a damaged file, and takes all the parts.
//
// UnRAR's licence asks for this paragraph to travel with it:
//
//   UnRAR source code may be used in any software to handle RAR archives
//   without limitations free of charge, but cannot be used to develop RAR
//   (WinRAR) compatible archiver and to re-create RAR compression algorithm,
//   which is proprietary. Distribution of modified UnRAR source code in
//   separate form or as a part of other software is permitted, provided that
//   full text of this paragraph, starting from "UnRAR source code" words, is
//   included in license, or in documentation if license is not available, and
//   in source code comments of resulting package.
//
// So this project must never gain a tool that makes RAR files.
// -----------------------------------------------------------------------

import unrarFactory from "node-unrar-js/esm/js/unrar.js";

/** One file of an archive. Reads are synchronous because UnRAR's are. */
export interface Part {
  name: string;
  size: number;
  read(at: number, length: number): Uint8Array;
}

export interface Entry {
  name: string;
  directory: boolean;
  encrypted: boolean;
  /** Unpacked size, as the archive states it. */
  size: number;
  /** Has a size but no data: RAR5 can store identical files once. */
  reference: boolean;
  /** Local time in the format DOS used, which ZIP uses too. */
  dosTime: number;
  /** Unix file mode, or 0 when the archive was made on another system. */
  mode: number;
}

export type RarFailure =
  | "NOT_RAR"
  | "DAMAGED"
  | "UNSUPPORTED"
  | "NEEDS_PASSWORD"
  | "WRONG_PASSWORD"
  | "MISSING_PART"
  | "OUT_OF_MEMORY";

export class RarError extends Error {
  constructor(
    readonly reason: RarFailure,
    /** For MISSING_PART, the name of the part UnRAR asked for. */
    readonly detail = "",
  ) {
    super(`${reason} ${detail}`.trim());
    this.name = "RarError";
  }
}

/**
 * What became of one file. "locked" is a locked file that didn't open although
 * another one did: files in one archive can have different passwords.
 */
export type Outcome = "ok" | "damaged" | "locked" | "unsupported" | "link";

export interface Extracted {
  entry: Entry;
  outcome: Outcome;
  /** This file's own path, and the path of the file it is a copy of. */
  path: string;
  copyOf?: string;
}

interface State {
  errCode: number;
}
interface RawHeader {
  state: State;
  name: string;
  flags: number;
  packSize: number;
  unpSize: number;
  hostOS: number;
  time: number;
  fileAttr: number;
}
interface RarArchive {
  open(path: string, password: string, listOnly: boolean): { state: State; flags: number };
  getFileHeader(): RawHeader;
  readFile(skip: boolean): State;
  delete(): void;
}
interface Unrar {
  HEAPU8: Uint8Array;
  RarArchive: new () => RarArchive;
  extractor: unknown;
}

const END = 10;
const NO_MEMORY = 11;
const BAD_DATA = 12;
const BAD_ARCHIVE = 13;
const UNKNOWN_FORMAT = 14;
const EOPEN = 15;
const MISSING_PASSWORD = 22;
const BAD_PASSWORD = 24;

const HEADERS_ENCRYPTED = 0x080;

const SPLIT_BEFORE = 0x01;
const ENCRYPTED = 0x04;
const DIRECTORY = 0x20;

const UNIX = 3;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/** Enough to keep the many small header reads off the disk. */
const READ_AHEAD = 1 << 20;

/** "photos.part03.rar" → 3, "photos.rar" → 1, "photos.r00" → 2. */
export function partNumber(name: string): number {
  const modern = /\.part0*(\d+)\.(?:rar|cbr|exe)$/i.exec(name);
  if (modern) return Number(modern[1]) || 1;
  const old = /\.([r-z])(\d\d)$/i.exec(name);
  if (old) return (old[1].toLowerCase().charCodeAt(0) - 114) * 100 + Number(old[2]) + 2;
  return 1;
}

/** Which archive a part belongs to: its name without the part number. */
export const setName = (name: string): string =>
  name.replace(/(?:\.part\d+)?\.(?:rar|cbr|exe)$/i, "").replace(/\.[r-z]\d\d$/i, "");

export class RarReader {
  private readonly parts: Part[];
  private readonly open = new Map<number, { part: Part; at: number; from: number; cache: Uint8Array }>();
  private nextHandle = 1;
  private sink: ((bytes: Uint8Array) => void) | undefined;
  /** The path UnRAR last made a file at, and the one it last copied from. */
  private created: string | undefined;
  private copied: string | undefined;
  /** An error thrown by our own callbacks, which must not be mistaken for UnRAR's. */
  private thrown: unknown;

  private constructor(
    private readonly unrar: Unrar,
    parts: Part[],
  ) {
    this.parts = [...parts].sort((a, b) => partNumber(a.name) - partNumber(b.name));
    unrar.extractor = this.callbacks();
  }

  static async create(wasmBinary: ArrayBuffer, parts: Part[]): Promise<RarReader> {
    const factory = unrarFactory as unknown as (o: { wasmBinary: ArrayBuffer }) => Promise<Unrar>;
    return new RarReader(await factory({ wasmBinary }), parts);
  }

  private callbacks() {
    const guard = <A extends unknown[], R>(fn: (...a: A) => R) =>
      (...a: A): R => {
        try {
          return fn(...a);
        } catch (e) {
          this.thrown = e;
          throw e;
        }
      };
    return {
      open: guard((path: string) => {
        const wanted = path.toLowerCase();
        const part = this.parts.find((p) => p.name.toLowerCase() === wanted);
        if (!part && this.created !== undefined && setName(path) !== setName(this.parts[0].name)) {
          // A file that is a copy of an earlier one. UnRAR wants to read that
          // one back, but it's no longer here: the caller makes the copy.
          this.copied = path;
          return this.nextHandle++;
        }
        // UnRAR asks for a missing part again and again, so stop it here.
        if (!part) throw new RarError("MISSING_PART", path);
        const handle = this.nextHandle++;
        this.open.set(handle, { part, at: 0, from: 0, cache: new Uint8Array() });
        return handle;
      }),
      create: guard((path: string) => {
        this.created = path;
        return this.nextHandle++;
      }),
      close: (handle: number) => void this.open.delete(handle),
      read: guard((handle: number, buf: number, size: number) => {
        const f = this.open.get(handle);
        if (!f) return 0;
        const length = Math.min(size, f.part.size - f.at);
        if (length <= 0) return 0;
        if (f.at < f.from || f.at + length > f.from + f.cache.length) {
          f.cache = f.part.read(f.at, Math.min(Math.max(length, READ_AHEAD), f.part.size - f.at));
          f.from = f.at;
        }
        const start = f.at - f.from;
        this.unrar.HEAPU8.set(f.cache.subarray(start, start + length), buf);
        f.at += length;
        return length;
      }),
      write: guard((_handle: number, buf: number, size: number) => {
        // Copied, because UnRAR reuses this memory straight away.
        this.sink?.(this.unrar.HEAPU8.slice(buf, buf + size));
        return true;
      }),
      tell: (handle: number) => this.open.get(handle)?.at ?? 0,
      seek: (handle: number, pos: number, from: "SET" | "CUR" | "END") => {
        const f = this.open.get(handle);
        if (!f) return true;
        const at = from === "SET" ? pos : from === "CUR" ? f.at + pos : f.part.size + pos;
        if (at < 0) return false;
        f.at = at;
        return true;
      },
    };
  }

  /** Runs one call into UnRAR, turning a crash inside it into an error we know. */
  private call<T>(fn: () => T): T {
    this.thrown = undefined;
    try {
      return fn();
    } catch (e) {
      if (this.thrown) throw this.thrown;
      if (/memory|out of bounds|OOM/i.test(String(e))) throw new RarError("OUT_OF_MEMORY");
      throw new RarError("DAMAGED", String(e).slice(0, 80));
    }
  }

  private start(password: string, listOnly: boolean): { archive: RarArchive; namesLocked: boolean } {
    const archive = new this.unrar.RarArchive();
    const { state, flags } = this.call(() => archive.open(this.parts[0].name, password, listOnly));
    if (state.errCode) throw failure(state.errCode, password);
    return { archive, namesLocked: (flags & HEADERS_ENCRYPTED) !== 0 };
  }

  /** Everything in the archive, without unpacking it. */
  list(password = ""): { entries: Entry[]; cutShort: boolean } {
    const { archive, namesLocked } = this.start(password, true);
    const entries: Entry[] = [];
    try {
      for (;;) {
        const h = this.call(() => archive.getFileHeader());
        if (h.state.errCode === END) return { entries, cutShort: false };
        if (h.state.errCode) {
          const f = failure(h.state.errCode, password);
          // The old format can't tell a wrong password from damage.
          if (f.reason === "DAMAGED" && !entries.length && namesLocked && password)
            throw new RarError("WRONG_PASSWORD");
          if (f.reason !== "DAMAGED" || !entries.length) throw f;
          return { entries, cutShort: true };
        }
        if (!(h.flags & SPLIT_BEFORE)) entries.push(entry(h));
        const { errCode } = this.call(() => archive.readFile(true));
        if (errCode) {
          if (errCode !== BAD_DATA) throw failure(errCode, password);
          return { entries, cutShort: true };
        }
      }
    } catch (e) {
      // UnRAR reads on from wherever it starts, so with the first part gone it
      // asks for the next one instead.
      if (e instanceof RarError && e.reason === "MISSING_PART" && (!entries.length || partNumber(this.parts[0].name) > 1))
        throw new RarError("MISSING_PART", "1");
      throw e;
    } finally {
      this.finish(archive);
    }
  }

  /**
   * Unpacks the files one after another. Each one's bytes go to `onBytes` while
   * it is being unpacked, and it is yielded once that is finished.
   */
  *extract(
    password: string,
    onBytes: (bytes: Uint8Array) => void,
  ): Generator<Extracted, { cutShort: boolean }> {
    const { archive } = this.start(password, false);
    let unlocked = false;
    let first = true;
    try {
      for (;;) {
        const h = this.call(() => archive.getFileHeader());
        if (h.state.errCode === END) return { cutShort: false };
        if (h.state.errCode) {
          const f = failure(h.state.errCode, password);
          if (f.reason !== "DAMAGED") throw f;
          return { cutShort: true };
        }
        // It starts in the middle of a file, so this isn't the first part. Listing
        // leaves such files out, and RAR 2 didn't mark first parts at all.
        if (first && h.flags & SPLIT_BEFORE) throw new RarError("MISSING_PART", "1");
        first = false;
        const e = entry(h);
        this.created = this.copied = undefined;
        this.sink = onBytes;
        const { errCode } = this.call(() => archive.readFile(false));
        this.sink = undefined;
        // The old format can't tell a wrong password from damage. If nothing
        // locked has opened yet, the password is by far the likelier cause.
        if (errCode === BAD_DATA && e.encrypted && !unlocked) throw new RarError("WRONG_PASSWORD");
        if (errCode === MISSING_PASSWORD || (errCode === BAD_PASSWORD && !unlocked) || errCode === NO_MEMORY)
          throw failure(errCode, password);
        if (e.encrypted && !errCode) unlocked = true;
        const link =
          (e.mode & S_IFMT) === S_IFLNK || (!errCode && !e.directory && e.size > 0 && this.created === undefined);
        const copyOf = this.copied;
        yield {
          entry: e,
          path: this.created ?? e.name,
          copyOf,
          outcome: link
            ? "link"
            : !errCode || copyOf !== undefined
              ? "ok"
              : e.encrypted
                ? "locked"
                : errCode === UNKNOWN_FORMAT || errCode === EOPEN
                  ? "unsupported"
                  : "damaged",
        };
      }
    } finally {
      this.finish(archive);
    }
  }

  private finish(archive: RarArchive) {
    this.sink = undefined;
    this.open.clear();
    try {
      archive.delete();
    } catch {
      // It crashed. The worker holding it is thrown away afterwards.
    }
  }
}

function entry(h: RawHeader): Entry {
  return {
    name: h.name,
    directory: (h.flags & DIRECTORY) !== 0,
    encrypted: (h.flags & ENCRYPTED) !== 0,
    size: h.unpSize,
    reference: !(h.flags & DIRECTORY) && h.unpSize > 0 && h.packSize === 0,
    dosTime: h.time >>> 0,
    mode: h.hostOS === UNIX ? h.fileAttr & 0xffff : 0,
  };
}

function failure(code: number, password: string): RarError {
  if (code === MISSING_PASSWORD) return new RarError("NEEDS_PASSWORD");
  if (code === BAD_PASSWORD) return new RarError(password ? "WRONG_PASSWORD" : "NEEDS_PASSWORD");
  if (code === BAD_ARCHIVE) return new RarError("NOT_RAR");
  if (code === UNKNOWN_FORMAT) return new RarError("UNSUPPORTED");
  if (code === NO_MEMORY) return new RarError("OUT_OF_MEMORY");
  return new RarError("DAMAGED", `UnRAR ${code}`);
}
