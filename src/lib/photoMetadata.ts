// -----------------------------------------------------------------------
// Reads the metadata in a photo. Shared by /exif-viewer/ and /remove-exif/.
//
// Two rules matter more than covering every field:
//
//   1. "Nothing found" and "couldn't read it" are different answers. Someone
//      deciding whether to post a photo acts on the first one, so anything that
//      goes wrong on the way must surface as `partial` or "unreadable", never as
//      an empty list.
//   2. Every field the file yields is listed. Unknown names fall through to
//      "Everything else" instead of being dropped.
//
// src/lib/photoContainers.ts finds the blocks; this file interprets them. From
// exifr we take only its tables of tag names and values. Its parser rejects
// WebP, rejects any HEIC whose ftyp box is longer than 50 bytes, stops at the
// first tag it doesn't understand, and reports none of that to the caller.
//
// Loaded lazily, and it loads exifr lazily in turn.
// -----------------------------------------------------------------------
import { loadPart } from "./loadPart";
import {
  ascii,
  collectBlocks,
  fromPhotoshop,
  sniff,
  text,
  view,
  type PhotoKind,
  type RawBlocks,
} from "./photoContainers";

export type { PhotoKind };

export type GroupId =
  | "location"
  | "time"
  | "camera"
  | "people"
  | "description"
  | "software"
  | "settings"
  | "other"
  | "format";

/** In the order they're shown: what can identify someone comes first. */
export const GROUP_TITLES: Record<GroupId, string> = {
  location: "Location",
  time: "Date and time",
  camera: "Camera and device",
  people: "People and copyright",
  description: "Title, caption and comments",
  software: "Software and editing",
  settings: "Camera settings",
  other: "Everything else",
  format: "Image format",
};
const GROUP_ORDER = Object.keys(GROUP_TITLES) as GroupId[];

export interface MetaField {
  group: GroupId;
  label: string;
  value: string;
  source: "EXIF" | "XMP" | "IPTC" | "PNG text" | "JPEG comment" | "Photoshop";
}

export interface PhotoMetadata {
  kind: PhotoKind;
  /**
   * "none" means the file was read in full and held nothing beyond ordinary
   * format details. "unreadable" means we can't say.
   */
  status: "found" | "none" | "unreadable";
  /** Something was read, but part of the file couldn't be. */
  partial: boolean;
  fields: MetaField[];
  position?: { lat: number; lon: number };
  /** The small JPEG preview some cameras store next to the photo. */
  thumbnail?: Uint8Array;
  /** Data that is present but that we can't decode, in plain words. */
  notDecoded: string[];
}

/** Longest value kept. AI image prompts run long; depth maps run to megabytes. */
const MAX_VALUE = 4000;
/** Editing software can save thousands of slider positions. */
const MAX_MINOR = 600;
const MAX_FIELDS = 5000;

// ---- Entry point ------------------------------------------------------------

/** Null when the bytes aren't one of the formats we read. */
export async function readPhotoMetadata(file: Blob): Promise<PhotoMetadata | null> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = sniff(bytes);
  if (!kind) return null;

  const raw = await collectBlocks(bytes, kind);
  const out: Collected = { fields: [], seen: new Map(), minor: 0, positions: [] };

  for (const t of raw.texts) addText(out, t);
  if (raw.tiff.length) {
    const mod = await loadPart(() => import("exifr"));
    const tables: Tables = { keys: mod.tagKeys, values: mod.tagValues };
    // Blocks can turn up inside blocks, so the list may grow as it's read.
    for (let i = 0; i < raw.tiff.length && i < 64; i++) {
      attempt(raw, () => readTiff(raw.tiff[i], out, raw, tables, kind === "tiff" && i === 0));
    }
  }
  for (const block of raw.iptc) attempt(raw, () => readIptc(block, out, raw));
  for (const block of raw.xmp) attempt(raw, () => readXmp(xmpText(block), out));

  const position = settlePositions(out);
  if (out.minor > MAX_MINOR) raw.notes.add(`${out.minor - MAX_MINOR} more editing settings`);

  const fields = out.fields
    .map((f, i) => ({ f, i, rank: LABEL_ORDER.get(f.label.replace(/ \((?:EXIF|XMP|IPTC|PNG text)\)$/, "")) ?? 999 }))
    .sort(
      (a, b) =>
        GROUP_ORDER.indexOf(a.f.group) - GROUP_ORDER.indexOf(b.f.group) || a.rank - b.rank || a.i - b.i,
    )
    .map(({ f }) => f);
  const meaningful = fields.some((f) => f.group !== "format");
  const notDecoded = [...raw.notes];
  const found = !!position || meaningful || !!raw.thumbnail || notDecoded.length > 0;

  return {
    kind,
    status: found ? "found" : raw.partial ? "unreadable" : "none",
    partial: raw.partial,
    fields,
    position,
    thumbnail: raw.thumbnail,
    notDecoded,
  };
}

/** One bad block mustn't take the others down with it. */
function attempt(raw: RawBlocks, read: () => boolean | void) {
  try {
    if (read() === false) raw.partial = true;
  } catch {
    raw.partial = true;
  }
}

// ---- Collecting fields ------------------------------------------------------

interface Collected {
  fields: MetaField[];
  seen: Map<string, string[]>;
  /** How many fields went to the two least important groups. */
  minor: number;
  positions: { lat: number; lon: number; source: MetaField["source"]; path: string }[];
}

const field = (group: GroupId, label: string, value: string, source: MetaField["source"]): MetaField => ({
  group,
  label,
  value,
  source,
});

/** Add a field, unless the file already said the same thing somewhere else. */
function add(out: Collected, f: MetaField) {
  // Control and text-direction characters could disguise what a value says.
  let value = f.value
    // eslint-disable-next-line no-control-regex
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .trim();
  if (!value) return;
  if (out.fields.length >= MAX_FIELDS) throw new Error("too many fields");
  if (value.length > MAX_VALUE) {
    value = `${value.slice(0, MAX_VALUE)}… (${value.length.toLocaleString("en-GB")} characters in all)`;
  }
  const said = out.seen.get(f.label);
  if (said) {
    // XMP repeats EXIF by design. Where the two disagree, both are shown: that
    // can mean the photo was edited. A bare number against words is the same
    // setting in code, not a disagreement.
    if (said.includes(value)) return;
    if (
      f.source === "XMP" &&
      (f.group === "settings" || f.group === "other" || f.group === "format") &&
      /^[\d.]+$/.test(value) &&
      said.some((v) => /[a-z]{3}/i.test(v))
    ) {
      return;
    }
    said.push(value);
    out.fields.push({ ...f, value, label: `${f.label} (${f.source})` });
    return;
  }
  if ((f.group === "other" || f.group === "format") && ++out.minor > MAX_MINOR) return;
  out.seen.set(f.label, [value]);
  out.fields.push({ ...f, value });
}

// ---- Names and values -------------------------------------------------------

type Format = (v: unknown, all: Record<string, unknown>) => string;

const num = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const m = typeof v === "string" && /^(-?\d+(?:\.\d+)?)(?:\/(\d+))?$/.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]) / (m[2] ? Number(m[2]) : 1);
  return Number.isFinite(n) ? n : null;
};
const tidy = (n: number, places = 2) => String(Number(n.toFixed(places)));
const unit =
  (suffix: string, places = 2): Format =>
  (v) => {
    const n = num(v);
    return n === null ? show(v) : tidy(n, places) + suffix;
  };
const exposure: Format = (v) => {
  const n = num(v);
  if (n === null || n <= 0) return show(v);
  return n < 0.4 ? `1/${Math.round(1 / n)} s` : `${tidy(n)} s`;
};
const date =
  (zoneKey?: string): Format =>
  (v, all) =>
    formatDate(show(v), zoneKey ? show(all[zoneKey]) : "");

const MONTHS =
  "January February March April May June July August September October November December".split(" ");

/**
 * Dates are shown as the camera wrote them. Turning one into the reader's own
 * time zone would quietly change the hour, and sometimes the day.
 */
export function formatDate(s: string, zone = ""): string {
  const m = /^(\d{4})[:-](\d\d)[:-](\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?\s*(Z|[+-]\d\d:?\d\d)?)?/.exec(s.trim());
  if (!m || +m[2] < 1 || +m[2] > 12) return s;
  const day = `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}`;
  if (!m[4]) return day;
  const z = (m[7] ?? zone).trim();
  const utc = !z ? "" : /^(Z|[+-]00:?00)$/.test(z) ? " UTC" : ` (UTC${z})`;
  return `${day}, ${m[4]}:${m[5]}${m[6] ? `:${m[6]}` : ""}${utc}`;
}

/** Anything, as text. */
function show(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? tidy(v, 6) : "";
  if (v instanceof Uint8Array) {
    // Version numbers are stored as four digits in bytes.
    if (v.length === 4 && v.every((x) => x >= 0x30 && x <= 0x39)) return ascii(v, 0, 4);
    return v.length <= 8 ? Array.from(v).join(", ") : `${v.length.toLocaleString("en-GB")} bytes of data`;
  }
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    return Array.from(v as ArrayLike<unknown>, show).filter(Boolean).join(", ");
  }
  if (typeof v === "object") return Object.values(v).map(show).filter(Boolean).join(", ");
  return String(v);
}

const utf16: Format = (v) => (v instanceof Uint8Array ? new TextDecoder("utf-16le").decode(v) : show(v));

/** Names shared by EXIF, XMP and IPTC. Anything not here goes to "other". */
const KNOWN: Record<string, [GroupId, string, Format?]> = {
  // Location. The position itself is handled apart from these.
  GPSAltitude: ["location", "Altitude", (v, all) => {
    const ref = all.GPSAltitudeRef;
    const below = num(ref instanceof Uint8Array ? ref[0] : ref) === 1;
    const n = num(v);
    return n === null ? show(v) : `${tidy(n, 1)} m ${below ? "below" : "above"} sea level`;
  }],
  GPSImgDirection: ["location", "Direction the camera faced", unit("°", 1)],
  GPSHPositioningError: ["location", "Accuracy", (v) => {
    const n = num(v);
    return n === null ? show(v) : `within about ${tidy(n, 1)} m`;
  }],
  GPSSpeed: ["location", "Speed", (v, all) => {
    const units: Record<string, string> = { K: " km/h", M: " mph", N: " knots" };
    const n = num(v);
    return n === null ? show(v) : tidy(n, 1) + (units[show(all.GPSSpeedRef)[0]] ?? "");
  }],
  GPSDestBearing: ["location", "Bearing to destination", unit("°", 1)],
  GPSAreaInformation: ["location", "Area", charset],
  GPSProcessingMethod: ["location", "How the position was found", charset],
  City: ["location", "City"],
  Sublocation: ["location", "Place"],
  Location: ["location", "Place"],
  State: ["location", "State or region"],
  ProvinceState: ["location", "State or region"],
  Country: ["location", "Country"],
  CountryName: ["location", "Country"],
  CountryCode: ["location", "Country code"],

  DateTimeOriginal: ["time", "Date taken", date("OffsetTimeOriginal")],
  DateCreated: ["time", "Date created", (v) => formatDate(show(v).replace(/^(\d{4})(\d\d)(\d\d)$/, "$1:$2:$3"))],
  CreateDate: ["time", "Date saved by the camera", date("OffsetTimeDigitized")],
  ModifyDate: ["time", "Last modified", date("OffsetTime")],
  MetadataDate: ["time", "Metadata last changed", date()],

  Make: ["camera", "Camera brand"],
  Model: ["camera", "Camera model"],
  SerialNumber: ["camera", "Camera serial number"],
  BodySerialNumber: ["camera", "Camera serial number"],
  LensMake: ["camera", "Lens brand"],
  LensModel: ["camera", "Lens"],
  Lens: ["camera", "Lens"],
  LensSerialNumber: ["camera", "Lens serial number"],
  HostComputer: ["camera", "Device"],
  UniqueCameraModel: ["camera", "Camera model name"],
  ImageUniqueID: ["camera", "Photo ID"],

  Artist: ["people", "Author"],
  Byline: ["people", "Author"],
  creator: ["people", "Author"],
  XPAuthor: ["people", "Author", utf16],
  CameraOwnerName: ["people", "Camera owner"],
  OwnerName: ["people", "Camera owner"],
  Copyright: ["people", "Copyright"],
  CopyrightNotice: ["people", "Copyright"],
  rights: ["people", "Copyright"],
  Credit: ["people", "Credit"],
  Source: ["people", "Source"],
  Contact: ["people", "Contact"],
  PersonInImage: ["people", "Person shown"],
  RegionPersonDisplayName: ["people", "Person tagged"],
  PersonDisplayName: ["people", "Person tagged"],
  CaptionWriter: ["people", "Caption writer"],

  ImageDescription: ["description", "Description"],
  Caption: ["description", "Description"],
  description: ["description", "Description"],
  ObjectName: ["description", "Title"],
  title: ["description", "Title"],
  XPTitle: ["description", "Title", utf16],
  XPSubject: ["description", "Subject", utf16],
  XPComment: ["description", "Comment", utf16],
  XPKeywords: ["description", "Keywords", utf16],
  Keywords: ["description", "Keywords"],
  subject: ["description", "Keywords"],
  Headline: ["description", "Headline"],
  SpecialInstructions: ["description", "Instructions"],
  Instructions: ["description", "Instructions"],
  userComment: ["description", "Comment", charset],
  UserComment: ["description", "Comment", charset],
  Rating: ["description", "Rating"],

  Software: ["software", "Software"],
  ProcessingSoftware: ["software", "Processing software"],
  CreatorTool: ["software", "Software"],
  DocumentID: ["software", "Document ID"],
  InstanceID: ["software", "Version ID"],
  OriginalDocumentID: ["software", "Original document ID"],
  DigitalSourceType: ["software", "How the image was made", (v) => show(v).split("/").pop() ?? ""],

  ExposureTime: ["settings", "Exposure", exposure],
  FNumber: ["settings", "Aperture", (v) => (num(v) === null ? show(v) : `f/${tidy(num(v)!, 1)}`)],
  ISO: ["settings", "ISO"],
  ISOSpeedRatings: ["settings", "ISO"],
  PhotographicSensitivity: ["settings", "ISO"],
  FocalLength: ["settings", "Focal length", unit(" mm", 1)],
  FocalLengthIn35mmFormat: ["settings", "Focal length (35 mm equivalent)", unit(" mm", 0)],
  FocalLengthIn35mmFilm: ["settings", "Focal length (35 mm equivalent)", unit(" mm", 0)],
  ExposureCompensation: ["settings", "Exposure compensation", unit(" EV")],
  ExposureBiasValue: ["settings", "Exposure compensation", unit(" EV")],
  Flash: ["settings", "Flash"],
  WhiteBalance: ["settings", "White balance"],
  MeteringMode: ["settings", "Metering"],
  ExposureProgram: ["settings", "Exposure program"],
  ExposureMode: ["settings", "Exposure mode"],
  SceneCaptureType: ["settings", "Scene type"],
  DigitalZoomRatio: ["settings", "Digital zoom", unit("×")],
};

/** Within a group, fields are shown in the order they're listed above. */
const LABEL_ORDER = new Map<string, number>();
for (const [, label] of Object.values(KNOWN)) {
  if (!LABEL_ORDER.has(label)) LABEL_ORDER.set(label, LABEL_ORDER.size);
}

/** Describes the file, not the photo. A browser's own export writes these. */
const FORMAT = new Set(
  (
    "ImageWidth ImageHeight ImageLength BitsPerSample Compression PhotometricInterpretation FillOrder " +
    "SamplesPerPixel RowsPerStrip PlanarConfiguration SampleFormat Predictor TileWidth TileLength Orientation " +
    "XResolution YResolution ResolutionUnit YCbCrPositioning YCbCrCoefficients YCbCrSubSampling " +
    "ReferenceBlackWhite TransferFunction WhitePoint PrimaryChromaticities ExifVersion FlashpixVersion " +
    "ComponentsConfiguration ColorSpace ExifImageWidth ExifImageHeight PixelXDimension PixelYDimension " +
    "InteropIndex InteropVersion NewSubfileType SubfileType ExtraSamples ColorMode ICCProfile format " +
    "NativeDigest hasExtendedXMP HasExtendedXMP ApplicationRecordVersion EnvelopeRecordVersion CodedCharacterSet"
  ).split(" "),
);

/** Merged into another field, or only an address inside the file. */
const SKIP = new Set(
  (
    "GPSLatitude GPSLatitudeRef GPSLongitude GPSLongitudeRef GPSAltitudeRef GPSSpeedRef " +
    "GPSImgDirectionRef GPSDestBearingRef GPSVersionID GPSDateStamp GPSTimeStamp OffsetTime OffsetTimeOriginal " +
    "OffsetTimeDigitized StripOffsets StripByteCounts TileOffsets TileByteCounts JPEGTables SubIFDs Padding " +
    "OffsetSchema ThumbnailOffset ThumbnailLength ExifOffset GPSInfo InteropOffset"
  ).split(" "),
);

/** EXIF free text starts with 8 bytes naming its encoding. */
function charset(v: unknown, all: Record<string, unknown>): string {
  if (!(v instanceof Uint8Array)) return show(v);
  const code = ascii(v, 0, 8);
  const body = v.subarray(8);
  if (code.startsWith("UNICODE")) {
    // It should follow the block's byte order, but software gets this wrong.
    // Latin letters settle it: their zero byte is always on the same side.
    let even = 0;
    let odd = 0;
    for (let i = 0; i + 1 < body.length; i += 2) {
      if (body[i] === 0) even++;
      if (body[i + 1] === 0) odd++;
    }
    const big = even === odd ? !all[LITTLE_ENDIAN] : even > odd;
    return new TextDecoder(big ? "utf-16be" : "utf-16le").decode(body);
  }
  if (code.startsWith("JIS")) return new TextDecoder("iso-2022-jp").decode(body);
  if (code.startsWith("ASCII") || code === "\0\0\0\0\0\0\0\0") return text(body);
  return text(v);
}
const LITTLE_ENDIAN = "\0le";

/** "SubSecTimeOriginal" → "Sub sec time original". */
function humanise(key: string): string {
  const s = key
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((w, i) => (w.length > 1 && w === w.toUpperCase() ? w : i ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1)))
    .join(" ");
  return s || key;
}

function addNamed(
  out: Collected,
  key: string,
  v: unknown,
  all: Record<string, unknown>,
  source: MetaField["source"],
  fallback: GroupId = "other",
) {
  if (SKIP.has(key)) return;
  const known = Object.hasOwn(KNOWN, key) ? KNOWN[key] : undefined;
  if (known) add(out, field(known[0], known[1], (known[2] ?? show)(v, all), source));
  else add(out, field(FORMAT.has(key) ? "format" : fallback, humanise(key), show(v), source));
}

const isPosition = (lat: unknown, lon: unknown): boolean =>
  typeof lat === "number" &&
  typeof lon === "number" &&
  Math.abs(lat) <= 90 &&
  Math.abs(lon) <= 180;

/** 51.5 → 51°30′0″N */
export function formatPosition({ lat, lon }: { lat: number; lon: number }) {
  const dms = (n: number, pos: string, neg: string) => {
    const tenths = Math.round(Math.abs(n) * 36000);
    return `${Math.floor(tenths / 36000)}°${Math.floor((tenths % 36000) / 600)}′${tidy((tenths % 600) / 10, 1)}″${n < 0 ? neg : pos}`;
  };
  return {
    decimal: `${lat.toFixed(6)}, ${lon.toFixed(6)}`,
    degrees: `${dms(lat, "N", "S")} ${dms(lon, "E", "W")}`,
  };
}

// ---- Positions --------------------------------------------------------------

/** About 50 metres. Closer than this, two records are the same place. */
const SAME_PLACE = 0.0005;

/**
 * Pick the position to lead with: where the photo was taken. Any other place
 * the file gives is listed beside it, never dropped.
 */
function settlePositions(out: Collected): { lat: number; lon: number } | undefined {
  const main =
    out.positions.find((p) => !p.path) ?? out.positions.find((p) => /^Location created/.test(p.path));
  for (const p of out.positions) {
    if (p === main) continue;
    const far =
      !main || Math.abs(p.lat - main.lat) > SAME_PLACE || Math.abs(p.lon - main.lon) > SAME_PLACE;
    if (!far) continue;
    add(out, field("location", p.path ? `${p.path}: position` : "Another position", formatPosition(p).decimal, p.source));
  }
  return main && { lat: main.lat, lon: main.lon };
}

// ---- Free text --------------------------------------------------------------

const PNG_KEYS: Record<string, GroupId> = {
  author: "people",
  copyright: "people",
  title: "description",
  description: "description",
  comment: "description",
  "creation time": "time",
  "date:create": "time",
  "date:modify": "time",
  source: "camera",
};

function addText(out: Collected, t: RawBlocks["texts"][number]) {
  if (t.from === "jpeg") add(out, field("description", t.key, t.value, "JPEG comment"));
  else if (t.from === "photoshop") add(out, field("people", t.key, t.value, "Photoshop"));
  else if (t.key === "time") add(out, field("time", "Last modified", formatDate(t.value, "+00:00"), "PNG text"));
  // Anything else is software, or the prompts and settings AI image tools write.
  else add(out, field(PNG_KEYS[t.key.toLowerCase()] ?? "software", t.key, t.value, "PNG text"));
}

// ---- EXIF -------------------------------------------------------------------

interface Tables {
  keys: Map<string, Map<number, string>>;
  values: Map<string, Map<number, unknown>>;
}
type Tags = Record<string, unknown>;
type Block = "ifd0" | "exif" | "gps" | "interop";

/** Bytes per value for each TIFF type. 129 is EXIF 3's UTF-8 text. */
const TYPE_SIZE: Record<number, number> = {
  1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 129: 1,
};

/**
 * Read one TIFF structure: a whole .tiff file, or the block EXIF puts in other
 * formats. A tag that can't be read marks the result partial and is passed
 * over, so the ones after it still count.
 */
function readTiff(t: Uint8Array, out: Collected, raw: RawBlocks, tables: Tables, isFile: boolean): boolean {
  const dv = view(t);
  const le = t[0] === 0x49;
  if (!/^(II|MM)$/.test(ascii(t, 0, 2)) || t.length < 8 || dv.getUint16(2, le) !== 42) return false;
  const u16 = (at: number) => dv.getUint16(at, le);
  const u32 = (at: number) => dv.getUint32(at, le);
  const visited = new Set<number>();
  let whole = true;

  const directory = (at: number, block: Block, page: Record<Block, Tags>): number => {
    if (visited.has(at) || visited.size > 200) return 0;
    visited.add(at);
    if (at < 8 || at + 2 > t.length) {
      whole = false;
      return 0;
    }
    const count = u16(at);
    for (let n = 0; n < count; n++) {
      const p = at + 2 + n * 12;
      if (p + 12 > t.length) {
        whole = false;
        return 0;
      }
      const tag = u16(p);
      const type = u16(p + 2);
      const items = u32(p + 4);
      const size = (TYPE_SIZE[type] ?? 0) * items;
      const from = size > 4 ? u32(p + 8) : p + 8;
      if (!(type in TYPE_SIZE) || from + size > t.length) {
        whole = false;
        continue;
      }
      if (!size) continue;
      const data = t.subarray(from, from + size);

      if (tag === 0x8769) directory(u32(p + 8), "exif", page);
      else if (tag === 0x8825) directory(u32(p + 8), "gps", page);
      else if (tag === 0xa005) directory(u32(p + 8), "interop", page);
      else if (tag === 0x014a) {
        for (let k = 0; k < Math.min(items, 16) && size >= k * 4 + 4; k++) directory(u32(from + k * 4), "ifd0", page);
      } else if (tag === 700) raw.xmp.push(data);
      else if (tag === 33723) raw.iptc.push(data);
      else if (tag === 34377) fromPhotoshop(data, raw);
      else if (tag === 37724) raw.notes.add("Photoshop layers");
      else if (tag === 0x927c) raw.notes.add("the camera maker's private notes");
      else if (tag !== 34675) {
        const name =
          tables.keys.get(block)?.get(tag) ??
          tables.keys.get(block === "ifd0" ? "exif" : "ifd0")?.get(tag) ??
          `Unnamed tag ${tag}`;
        const value = tiffValue(data, type, items, u16, u32, dv, from, le);
        const words = tables.values.get(block)?.get(tag) as Record<string, unknown> | undefined;
        const code = value instanceof Uint8Array && value.length === 1 ? value[0] : value;
        // The first copy of a tag wins, so a preview can't overwrite the photo.
        page[block][name] ??= (typeof code === "number" && words?.[String(code)]) || value;
      }
    }
    const after = at + 2 + count * 12;
    return after + 4 <= t.length ? u32(after) : 0;
  };

  let at = u32(4);
  for (let n = 0; at && n < 100; n++) {
    const page: Record<Block, Tags> = { ifd0: {}, exif: {}, gps: {}, interop: {} };
    // Outside a TIFF file, a stray pointer to a second page is common and
    // harmless: that page only ever holds the preview.
    const wholeBefore: boolean = whole;
    at = directory(at, "ifd0", page);
    if (n && !isFile) whole = wholeBefore;
    takePage(page, t, out, raw, le, n > 0 && !isFile);
  }
  return whole;
}

function tiffValue(
  data: Uint8Array,
  type: number,
  items: number,
  u16: (at: number) => number,
  u32: (at: number) => number,
  dv: DataView,
  from: number,
  le: boolean,
): unknown {
  if (type === 2 || type === 129) {
    // Copyright holds two names with a zero between them.
    return text(data).split("\0").map((s) => s.trim()).filter(Boolean).join(", ");
  }
  if (type === 1 || type === 6 || type === 7) return data;
  const size = TYPE_SIZE[type];
  const one = (i: number): number => {
    const at = from + i * size;
    if (type === 3) return u16(at);
    if (type === 4 || type === 13) return u32(at);
    if (type === 5) return u32(at) / u32(at + 4);
    if (type === 8) return dv.getInt16(at, le);
    if (type === 9) return dv.getInt32(at, le);
    if (type === 10) return dv.getInt32(at, le) / dv.getInt32(at + 4, le);
    return type === 11 ? dv.getFloat32(at, le) : dv.getFloat64(at, le);
  };
  return items === 1 ? one(0) : Array.from({ length: Math.min(items, 256) }, (_, i) => one(i));
}

function takePage(
  page: Record<Block, Tags>,
  t: Uint8Array,
  out: Collected,
  raw: RawBlocks,
  le: boolean,
  previewOnly: boolean,
) {
  const { gps } = page;
  const start = page.ifd0.ThumbnailOffset;
  const length = page.ifd0.ThumbnailLength;
  if (typeof start === "number" && typeof length === "number" && start + length <= t.length) {
    const b = t.subarray(start, start + length);
    if (b[0] === 0xff && b[1] === 0xd8) raw.thumbnail ??= b;
  }

  const all = { ...page.ifd0, ...page.exif, ...gps, [LITTLE_ENDIAN]: le };
  for (const block of ["ifd0", "exif", "gps", "interop"] as Block[]) {
    for (const [key, v] of Object.entries(page[block])) {
      // A preview repeats the photo's format details with its own numbers.
      if (previewOnly && FORMAT.has(key)) continue;
      addNamed(out, key, v, all, "EXIF", block === "gps" ? "location" : "other");
    }
  }

  const lat = exifDegrees(gps.GPSLatitude, gps.GPSLatitudeRef, "NS");
  const lon = exifDegrees(gps.GPSLongitude, gps.GPSLongitudeRef, "EW");
  if (isPosition(lat, lon)) out.positions.push({ lat: lat!, lon: lon!, source: "EXIF", path: "" });
  else {
    // Half a position, or one that doesn't say north or south, is still a
    // location. Guessing the missing part could be wrong by half the world.
    const written = [
      [gps.GPSLatitude, gps.GPSLatitudeRef],
      [gps.GPSLongitude, gps.GPSLongitudeRef],
    ]
      .filter(([v]) => show(v))
      .map(([v, ref]) => `${show(v)} ${show(ref)}`.trim());
    if (written.length) add(out, field("location", AS_WRITTEN, written.join("; "), "EXIF"));
  }

  // The satellites' own clock: always UTC, whatever the camera was set to.
  const day = show(gps.GPSDateStamp);
  const h = Array.isArray(gps.GPSTimeStamp) ? (gps.GPSTimeStamp as number[]) : [];
  const p2 = (n: number) => String(Math.floor(n)).padStart(2, "0");
  const clock = h.length === 3 && h.every(Number.isFinite) ? h.map(p2).join(":") : "";
  if (day) add(out, field("time", "GPS time", formatDate(`${day} ${clock}`.trim(), "+00:00"), "EXIF"));
  else if (clock) add(out, field("time", "GPS time", `${clock} UTC`, "EXIF"));
}

const AS_WRITTEN = "GPS position, as written";

/** Degrees, minutes and seconds, plus the letter that gives the direction. */
function exifDegrees(v: unknown, ref: unknown, letters: string): number | undefined {
  const parts = Array.isArray(v) ? (v as number[]) : typeof v === "number" ? [v] : [];
  const letter = show(ref).trim().toUpperCase()[0];
  if (!parts.length || !letter || !letters.includes(letter)) return undefined;
  const [d, m = 0, s = 0] = parts;
  if (![d, m, s].every(Number.isFinite)) return undefined;
  const n = d + m / 60 + s / 3600;
  return letter === "S" || letter === "W" ? -n : n;
}

// ---- IPTC -------------------------------------------------------------------

const IPTC: Record<number, string> = {
  5: "ObjectName",
  15: "Category",
  25: "Keywords",
  40: "SpecialInstructions",
  55: "DateCreated",
  60: "TimeCreated",
  65: "Software",
  80: "Byline",
  85: "BylineTitle",
  90: "City",
  92: "Sublocation",
  95: "State",
  100: "CountryCode",
  101: "Country",
  105: "Headline",
  110: "Credit",
  115: "Source",
  116: "CopyrightNotice",
  118: "Contact",
  120: "Caption",
  122: "CaptionWriter",
};

function readIptc(b: Uint8Array, out: Collected, raw: RawBlocks) {
  const values = new Map<string, string[]>();
  let i = 0;
  while (i + 5 <= b.length && b[i] === 0x1c) {
    const record = b[i + 1];
    const tag = b[i + 2];
    const len = (b[i + 3] << 8) | b[i + 4];
    const end = i + 5 + len;
    if (len & 0x8000 || end > b.length) {
      raw.partial = true;
      break;
    }
    if (record === 2 && tag !== 0) {
      const name = IPTC[tag] ?? `IPTC field ${tag}`;
      values.set(name, [...(values.get(name) ?? []), text(b.subarray(i + 5, end))]);
    }
    i = end;
  }
  // Blocks are padded with zeros. Anything else means we lost our place.
  if (b.subarray(i).some((x) => x !== 0)) raw.partial = true;
  for (const [name, v] of values) addNamed(out, name, v.join(", "), {}, "IPTC");
}

// ---- XMP --------------------------------------------------------------------

const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const XMP_HISTORY = "http://ns.adobe.com/xap/1.0/mm/";

/** Usually UTF-8, but the standard allows UTF-16 too. */
function xmpText(b: Uint8Array): string {
  const big = (b[0] === 0xfe && b[1] === 0xff) || (b[0] === 0 && b[1] === 0x3c);
  const little = (b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0x3c && b[1] === 0);
  return new TextDecoder(big ? "utf-16be" : little ? "utf-16le" : "utf-8").decode(b);
}

/** What one group of properties says about a position. */
interface Scope {
  all: Record<string, unknown>;
  lat?: string;
  lon?: string;
}
// DJI drones write "GpsLongtitude", with that spelling.
const LATITUDE = /^(gps)?latitude$/i;
const LONGITUDE = /^(gps)?longt?itude$/i;

/** False when the packet can't be parsed. */
function readXmp(xml: string, out: Collected): boolean {
  let from = 0;
  let to = xml.length;
  while (from < to && xml.charCodeAt(from) <= 32) from++;
  while (to > from && xml.charCodeAt(to - 1) <= 32) to--;
  const src = xml.slice(from, to);
  // Software reserves empty packets for later: processing notes, no elements.
  if (!/<[^?]/.test(src)) return !src.replace(/<\?[^<>]*>/g, "").trim();
  // Never needed in XMP, and a way to make a small file expand without limit.
  if (/<!(DOCTYPE|ENTITY)/i.test(src)) return false;
  const doc = new DOMParser().parseFromString(src, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) return false;
  const roots = Array.from(doc.getElementsByTagNameNS(RDF, "RDF"));
  if (!roots.length) return !doc.documentElement.childElementCount && !doc.documentElement.textContent?.trim();

  const plain = (a: Attr) =>
    a.namespaceURI !== RDF && a.prefix !== "xml" && a.prefix !== "xmlns" && a.name !== "xmlns";

  const leaf = (el: Element | Attr, value: string, path: string, scope: Scope) => {
    const ns = el.prefix ?? "";
    // Face regions hold the name of whoever is in them.
    const key = ns === "mwg-rs" && el.localName === "Name" ? "RegionPersonDisplayName" : el.localName;
    const known = Object.hasOwn(KNOWN, key) ? KNOWN[key] : undefined;
    if (LATITUDE.test(key)) scope.lat = value.trim();
    else if (LONGITUDE.test(key)) scope.lon = value.trim();
    else if (key === "GPSTimeStamp") add(out, field("time", "GPS time", formatDate(value, "+00:00"), "XMP"));
    else if (path && known && /^Location/.test(path)) {
      const shown = (known[2] ?? show)(value, scope.all);
      add(out, field(known[0], `${path}: ${known[1].toLowerCase()}`, shown, "XMP"));
    } else if (path && !known) {
      add(out, field(ns === "stRef" ? "software" : "other", `${path}: ${humanise(key).toLowerCase()}`, value, "XMP"));
    } else {
      addNamed(out, key, value, scope.all, "XMP", ns === "xmpMM" || ns === "GCamera" ? "software" : "other");
    }
  };

  const settle = (scope: Scope, path: string) => {
    const lat = xmpDegrees(scope.lat, scope.all.GPSLatitudeRef);
    const lon = xmpDegrees(scope.lon, scope.all.GPSLongitudeRef);
    if (isPosition(lat, lon)) out.positions.push({ lat: lat!, lon: lon!, source: "XMP", path });
    else {
      const written = [scope.lat, scope.lon].filter(Boolean).join("; ");
      if (written) add(out, field("location", path ? `${path}: position` : AS_WRITTEN, written, "XMP"));
    }
  };

  // A property is an attribute, an element holding text, a list, or a nested
  // group of more properties. Only <rdf:*> elements carry structure.
  const walk = (node: Element, path: string, scope: Scope) => {
    const attrs = Array.from(node.attributes).filter(plain);
    for (const a of attrs) scope.all[a.localName] = a.value;
    for (const el of Array.from(node.children)) {
      if (!el.childElementCount) scope.all[el.localName] = el.textContent ?? "";
    }
    for (const a of attrs) leaf(a, a.value, path, scope);

    for (const el of Array.from(node.children)) {
      if (el.namespaceURI === RDF) {
        // In a list, each entry is its own group: two places, two positions.
        if (el.localName === "li") group(el, path);
        else walk(el, path, scope);
        continue;
      }
      if (el.localName === "History" && el.namespaceURI === XMP_HISTORY) {
        add(out, field("software", "Editing history", history(el), "XMP"));
        continue;
      }
      const inside = Array.from(el.getElementsByTagName("*"));
      // <rdf:value> is the value itself, with notes about it alongside.
      const values = inside.filter((x) => x.namespaceURI === RDF && x.localName === "value");
      const items = values.length ? values : inside.filter((x) => x.namespaceURI === RDF && x.localName === "li");
      const nested =
        inside.some((x) => x.namespaceURI !== RDF) ||
        [el, ...inside].some((x) => Array.from(x.attributes).some(plain));
      if (values.length || (!nested && items.length)) {
        const list = [...new Set(items.map((x) => x.textContent?.trim() ?? ""))].filter(Boolean);
        leaf(el, list.join(", "), path, scope);
      } else if (nested) group(el, humanise(el.localName));
      else leaf(el, el.getAttributeNS(RDF, "resource") ?? el.textContent ?? "", path, scope);
    }
  };
  const group = (el: Element, path: string) => {
    const scope: Scope = { all: {} };
    walk(el, path, scope);
    settle(scope, path);
  };

  for (const root of roots) group(root, "");
  return true;
}

/**
 * XMP writes "51,30.5N" or "51,30,30N". Other software writes plain degrees,
 * signed or with the direction in a field of its own.
 */
function xmpDegrees(s: string | undefined, ref: unknown): number | undefined {
  if (!s) return undefined;
  if (/^[+-]?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 0 && /^[SW]/i.test(show(ref).trim()) ? -n : n;
  }
  const m = /^(\d+),(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?([NSEW])$/i.exec(s);
  if (!m) return undefined;
  const n = +m[1] + +m[2] / 60 + (m[3] ? +m[3] / 3600 : 0);
  return /[SW]/i.test(m[4]) ? -n : n;
}

/** One line per recorded step: what was done, with what, and when. */
function history(el: Element): string {
  return Array.from(el.getElementsByTagNameNS(RDF, "li"))
    .map((li) => {
      const get = (name: string) => {
        for (const x of [li, ...Array.from(li.getElementsByTagName("*"))]) {
          if (x.localName === name) return x.textContent?.trim() ?? "";
          for (const a of Array.from(x.attributes)) if (a.localName === name) return a.value;
        }
        return "";
      };
      return [humanise(get("action") || "step"), get("softwareAgent"), formatDate(get("when"))].filter(Boolean).join(", ");
    })
    .join("\n");
}

// ---- Text export ------------------------------------------------------------

/** The whole result as plain text, for a download. */
export function metadataAsText(name: string, meta: PhotoMetadata): string {
  const lines = [`Metadata in ${name}`];
  if (meta.position) {
    const p = formatPosition(meta.position);
    lines.push("", "Position", `  ${p.decimal}`, `  ${p.degrees}`);
  }
  for (const g of GROUP_ORDER) {
    const fields = meta.fields.filter((f) => f.group === g);
    if (!fields.length) continue;
    lines.push("", GROUP_TITLES[g]);
    for (const f of fields) lines.push(`  ${f.label}: ${f.value.replace(/\n/g, "\n    ")}`);
  }
  if (meta.thumbnail) lines.push("", "The file also holds a small preview picture.");
  if (meta.notDecoded.length) lines.push("", `Present but not decoded: ${meta.notDecoded.join("; ")}.`);
  if (meta.partial) lines.push("", "Part of this file couldn't be read, so this list may be incomplete.");
  return lines.join("\n") + "\n";
}
