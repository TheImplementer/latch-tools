// CR2 and CR3 files small enough to build in a test: the real layout, with a
// JPG made by the test and filler where the sensor data would be.

import { Buffer } from "node:buffer";

export interface RawSpec {
  jpeg: Buffer;
  thumb?: Buffer;
  /** Exif orientation, 1 to 8. */
  orientation?: number;
  /** Size of the full photo, as the camera notes it. */
  full: [number, number];
  /** 1 for sRGB, 65535 for Adobe RGB. */
  colorSpace?: number;
  /** CR3 only: the main track holds something that isn't a JPG. */
  noJpeg?: boolean;
  /** CR3 only: put the JPG in the smaller preview box instead. */
  preview?: Buffer;
  /** CR3 only: shots in the file. */
  shots?: number;
}

export const DATE = "2024:03:09 16:45:20";
export const PRIVATE = ["SERIAL-0042", "Olivia Owner", "Arthur Artist"];

type Entry = [tag: number, type: number, value: number | number[] | string];

/** A little-endian TIFF directory followed by its long values. */
function directory(entries: Entry[], at: number, next = 0): Buffer {
  const values = entries.map(([, type, value]) => {
    if (typeof value === "string") return Buffer.from(value + "\0", "latin1");
    const list = [value].flat();
    const b = Buffer.alloc(list.length * (type === 3 ? 2 : 4));
    list.forEach((n, i) => (type === 3 ? b.writeUInt16LE(n, i * 2) : b.writeUInt32LE(n, i * 4)));
    return b;
  });
  const head = Buffer.alloc(2 + entries.length * 12 + 4);
  head.writeUInt16LE(entries.length, 0);
  const long: Buffer[] = [];
  let to = at + head.length;
  entries.forEach(([tag, type], i) => {
    const e = 2 + i * 12;
    const v = values[i];
    head.writeUInt16LE(tag, e);
    head.writeUInt16LE(type, e + 2);
    head.writeUInt32LE(type === 5 ? v.length / 8 : type === 3 ? v.length / 2 : type === 4 ? v.length / 4 : v.length, e + 4);
    if (v.length <= 4) v.copy(head, e + 8);
    else {
      head.writeUInt32LE(to, e + 8);
      long.push(v);
      to += v.length;
    }
  });
  head.writeUInt32LE(next, 2 + entries.length * 12);
  return Buffer.concat([head, ...long]);
}

const camera = (s: RawSpec): Entry[] => [
  [0x010f, 2, "Canon"],
  [0x0110, 2, "Canon EOS Test"],
  [0x0112, 3, s.orientation ?? 1],
  [0x0132, 2, DATE],
  [0x013b, 2, PRIVATE[2]],
];
const settings = (s: RawSpec): Entry[] => [
  [0x829a, 5, [1, 250]],
  [0x829d, 5, [8, 1]],
  [0x8827, 3, 400],
  [0x9003, 2, DATE],
  [0xa001, 3, s.colorSpace ?? 1],
  [0xa002, 4, s.full[0]],
  [0xa003, 4, s.full[1]],
  [0xa430, 2, PRIVATE[1]],
  [0xa431, 2, PRIVATE[0]],
  [0xa434, 2, "EF50mm f/1.8 STM"],
];
/** Stands in for the sensor data, at the end of the file. */
export const FILLER = Buffer.alloc(300_000, 0x5a);

export function makeCr2(s: RawSpec): Buffer {
  const thumb = s.thumb ?? Buffer.alloc(0);
  // Laid out twice: once to learn the sizes, once with the real addresses.
  const build = (exifAt: number, secondAt: number, gpsAt: number, thumbAt: number) => {
    const main = [
      ...camera(s),
      [0x0111, 4, thumbAt + thumb.length],
      [0x0117, 4, s.jpeg.length],
      [0x8769, 4, exifAt],
      [0x8825, 4, gpsAt],
    ].sort((a, b) => (a[0] as number) - (b[0] as number)) as Entry[];
    return [
      directory(main, 16, secondAt),
      directory(settings(s), exifAt),
      directory([[0x0201, 4, thumbAt], [0x0202, 4, thumb.length]], secondAt),
      directory([[1, 2, "N"], [2, 5, [51, 1, 30, 1, 0, 1]]], gpsAt),
    ];
  };
  const [a, b, c, d] = build(0, 0, 0, 0).map((x) => x.length);
  const at = 16 + a;
  const parts = build(at, at + b, at + b + c, at + b + c + d);
  const head = Buffer.from("49492a0010000000435202000000000000", "hex").subarray(0, 16);
  return Buffer.concat([head, ...parts, thumb, s.jpeg, FILLER]);
}

const box = (type: string, ...body: Buffer[]) => {
  const b = Buffer.concat(body);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(b.length + 8, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, b]);
};
const u32 = (...n: number[]) => {
  const b = Buffer.alloc(n.length * 4);
  n.forEach((x, i) => b.writeUInt32BE(x, i * 4));
  return b;
};
const tiffBlock = (entries: Entry[]) =>
  Buffer.concat([Buffer.from("49492a0008000000", "hex"), directory(entries, 8)]);

export function makeCr3(s: RawSpec): Buffer {
  const main = s.noJpeg ? Buffer.alloc(5000, 0x26) : s.jpeg;
  const build = (jpegAt: number) => {
    const shots = s.shots ?? 1;
    const canon = box(
      "uuid",
      Buffer.from("85c0b687820f11e08111f4ce462b6a48", "hex"),
      box("CNCV", Buffer.from("CanonCR3_001/01.09.00/00.00.00")),
      box("CMT1", tiffBlock(camera(s))),
      box("CMT2", tiffBlock(settings(s))),
      box("CMT4", tiffBlock([[1, 2, "N"], [2, 5, [51, 1, 30, 1, 0, 1]]])),
      ...(s.thumb ? [box("THMB", u32(0, (160 << 16) | 120, s.thumb.length, 0x10000), s.thumb)] : []),
    );
    const track = box(
      "trak",
      box("tkhd", u32(0, 0)),
      box(
        "mdia",
        box(
          "minf",
          box(
            "stbl",
            box("stsz", u32(0, 0, shots, ...Array(shots).fill(main.length))),
            box("co64", u32(0, shots, ...Array(shots).fill([0, jpegAt]).flat())),
          ),
        ),
      ),
    );
    return [
      box("ftyp", Buffer.from("crx "), u32(1), Buffer.from("crx isom")),
      box("moov", canon, track),
      ...(s.preview
        ? [
            box(
              "uuid",
              Buffer.from("eaf42b5e1c984b88b9fbb7dc406e4d16", "hex"),
              u32(0, 1),
              box("PRVW", u32(0, 0x10000 | 1620, (1080 << 16) | 1, s.preview.length), s.preview),
            ),
          ]
        : []),
    ];
  };
  const before = Buffer.concat(build(0)).length + 8;
  return Buffer.concat([...build(before), box("mdat", main, FILLER)]);
}
