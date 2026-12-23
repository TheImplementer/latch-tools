// Small RAR archives for the tests, laid out from the published RAR 5.0 format
// notes (rarlab.com/technote.htm). Files are only ever stored, not compressed:
// UnRAR's licence rules out making a real RAR packer, and what the compression
// does was checked on real archives instead.

import { createCipheriv, pbkdf2Sync } from "node:crypto";
import { crc32 } from "../src/lib/zipWriter";

const cat = (...p: Uint8Array[]) => new Uint8Array(Buffer.concat(p));
const u32 = (n: number) => new Uint8Array([n, n >>> 8, n >>> 16, n >>> 24]);
const utf8 = (s: string) => new TextEncoder().encode(s);
function vint(n: number): Uint8Array {
  const out: number[] = [];
  do {
    out.push((n % 128) | (n > 127 ? 128 : 0));
    n = Math.floor(n / 128);
  } while (n);
  return new Uint8Array(out);
}

const SIGNATURE = new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 7, 1, 0]);

function block(type: number, flags: number, body: Uint8Array, extra = new Uint8Array(), data?: Uint8Array): Uint8Array {
  const f = flags | (extra.length ? 1 : 0) | (data ? 2 : 0);
  const header = cat(
    vint(type),
    vint(f),
    extra.length ? vint(extra.length) : new Uint8Array(),
    data ? vint(data.length) : new Uint8Array(),
    body,
    extra,
  );
  const sized = cat(vint(header.length), header);
  return cat(u32(crc32(0, sized)), sized, data ?? new Uint8Array());
}

export interface RarFile {
  name: string;
  data?: Uint8Array;
  directory?: boolean;
  /** Unix mode. The archive then says it was made on Unix. */
  mode?: number;
  password?: string;
  /** Written with the wrong checksum, like a file damaged in transit. */
  damaged?: boolean;
  /** Stored as a pointer to this earlier file, as WinRAR can do for identical ones. */
  copyOf?: string;
}

/** 22 December 2026, 10:02:00 UTC. */
const MTIME = Date.UTC(2026, 11, 22, 10, 2) / 1000;

function fileBlock(f: RarFile, piece?: { data: Uint8Array; before: boolean; after: boolean }): Uint8Array {
  const whole = f.data ?? new Uint8Array();
  let data = piece?.data ?? whole;
  let extra = new Uint8Array();
  if (f.password) {
    const salt = new Uint8Array(16).fill(7);
    const iv = new Uint8Array(16).fill(9);
    const log = 5;
    const key = pbkdf2Sync(f.password, salt, 1 << log, 32, "sha256");
    const cipher = createCipheriv("aes-256-cbc", key, iv).setAutoPadding(false);
    const padded = new Uint8Array(Math.ceil(data.length / 16) * 16);
    padded.set(data);
    data = cat(cipher.update(padded), cipher.final());
    const record = cat(vint(1), vint(0), vint(0), new Uint8Array([log]), salt, iv);
    extra = cat(vint(record.length), record);
  }
  if (f.copyOf) {
    const target = utf8(f.copyOf);
    const record = cat(vint(5), vint(5), vint(0), vint(target.length), target);
    extra = cat(vint(record.length), record);
    data = new Uint8Array();
  }
  const name = utf8(f.name);
  const body = cat(
    vint((f.directory ? 1 : 0) | 2 | 4),
    vint(whole.length),
    vint(f.mode ?? (f.directory ? 0x10 : 0x20)),
    u32(MTIME),
    u32(crc32(0, piece?.after ? piece.data : whole) ^ (f.damaged ? 1 : 0)),
    vint(0), // stored
    vint(f.mode === undefined ? 0 : 1),
    vint(name.length),
    name,
  );
  return block(2, (piece?.before ? 8 : 0) | (piece?.after ? 16 : 0), body, extra, f.directory ? undefined : data);
}

const start = (volume?: number) =>
  cat(SIGNATURE, block(1, 0, volume === undefined ? vint(0) : volume ? cat(vint(3), vint(volume)) : vint(1)));

export const makeRar = (files: RarFile[]): Uint8Array =>
  cat(start(), ...files.map((f) => fileBlock(f)), block(5, 0, vint(0)));

/** One file cut across `count` parts, with `more` whole ones after it. */
export function makeSplitRar(f: RarFile, count: number, more: RarFile[] = []): Uint8Array[] {
  const whole = f.data!;
  const step = Math.ceil(whole.length / count);
  return Array.from({ length: count }, (_, i) => {
    const last = i === count - 1;
    const piece = { data: whole.slice(i * step, (i + 1) * step), before: i > 0, after: !last };
    return cat(start(i), fileBlock(f, piece), ...(last ? more.map((m) => fileBlock(m)) : []), block(5, 0, vint(last ? 0 : 1)));
  });
}
