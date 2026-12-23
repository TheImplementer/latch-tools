// -----------------------------------------------------------------------
// A PDF's document properties: read them in full, and change the four a
// person writes (title, author, subject, keywords).
//
// Pure document logic, like ./pdfMetadata, which it builds on: bytes in, a
// reading or bytes out, no DOM. The widget is ./viewMetadata.
//
// A PDF can hold its properties twice: in the Info dictionary, and again in an
// XMP packet. Viewers differ in which one they show, so the two can disagree
// without anyone noticing. read() reports both and says where they differ;
// edit() writes the new value to both, or it would create that disagreement.
//
// edit() is held to the same standard as ./pdfMetadata's clean(): it reads its
// own output back and throws if a field didn't take in either copy. It also
// writes one version of the file only. Most editors append a change and leave
// the old value in the bytes; a copy saved here does not contain the title it
// used to have.
//
// Dates are read, never set by the user. The only date that changes is the
// "last changed" one, to the moment of saving, because that is what happened.
// -----------------------------------------------------------------------

import {
  dateOf,
  decodeEntities,
  dictOf,
  dropLeftovers,
  inspectDoc,
  key,
  readXmp,
  streamText,
  textOf,
  xmpDate,
  type Findings,
} from "./pdfMetadata";
import { loadPart } from "./loadPart";
import type { PDFDict, PDFDocument, PDFObject, PDFRef } from "pdf-lib";

type Lib = typeof import("pdf-lib");

export type Field = "title" | "author" | "subject" | "keywords";

export const FIELDS: Field[] = ["title", "author", "subject", "keywords"];

export const FIELD_LABELS: Record<Field, string> = {
  title: "Title",
  author: "Author",
  subject: "Subject",
  keywords: "Keywords",
};

const INFO_KEY: Record<Field, string> = {
  title: "Title",
  author: "Author",
  subject: "Subject",
  keywords: "Keywords",
};

/**
 * The XMP properties that carry a field, in the order we read them. The dc:
 * and pdf:Keywords ones are the standard; the rest are what Acrobat 5-era
 * files and some converters wrote instead of, or as well as, the standard
 * ones ("xap" is XMP's old prefix).
 */
const XMP_TAGS: Record<Field, string[]> = {
  title: ["dc:title", "pdf:Title", "xmp:Title", "xap:Title"],
  author: ["dc:creator", "pdf:Author", "xmp:Author", "xap:Author"],
  subject: ["dc:description", "pdf:Subject"],
  keywords: ["pdf:Keywords", "dc:subject"],
};

/**
 * What an edit takes out, as a pattern for the property's name: the tags
 * above, under whatever prefix a file happens to use. Case matters: dc:subject
 * is the keyword list and pdf:Subject the subject; pdf:Creator and
 * xmp:CreatorTool are the software, not the author, and stay.
 */
const XMP_REMOVE: Record<Field, string> = {
  title: "[\\w.-]+:[Tt]itle",
  author: "dc:creator|[\\w.-]+:Author",
  subject: "dc:description|[\\w.-]+:Subject",
  keywords: "dc:subject|[\\w.-]+:Keywords",
};

export interface Properties {
  /** The Info dictionary's value, or XMP's where Info has none. "" if unset. */
  fields: Record<Field, string>;
  /** Fields the file's two copies disagree on. */
  conflicts: { field: Field; info: string; xmp: string }[];
  /** Everything else the file says about itself, in display order. */
  facts: { label: string; value: string }[];
  hasXmp: boolean;
}

export interface Reading {
  properties: Properties;
  /** What else is in the file: ./pdfMetadata's inventory. */
  findings: Findings;
  pages: number;
}

// ---- XMP --------------------------------------------------------------------

/** Every item of an XMP property: its rdf:li values, or its own text. */
function xmpItems(xml: string, tag: string): string[] {
  const el = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
  if (el) {
    const items = [
      ...el[1].matchAll(/<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/g),
    ]
      .map((m) => decodeEntities(m[1].replace(/<[^>]+>/g, "").trim()))
      .filter(Boolean);
    if (items.length) return items;
    const own = decodeEntities(el[1].replace(/<[^>]+>/g, "").trim());
    return own ? [own] : [];
  }
  const at = new RegExp(`\\s${tag}=(?:"([^"]*)"|'([^']*)')`).exec(xml);
  const v = at ? (at[1] ?? at[2]).trim() : "";
  return v ? [decodeEntities(v)] : [];
}

function xmpField(xml: string, field: Field): string {
  for (const tag of XMP_TAGS[field]) {
    const items = xmpItems(xml, tag);
    // Title and subject are one text in several languages, not a list: the
    // first is the default. Authors and keywords are lists.
    if (items.length)
      return field === "title" || field === "subject"
        ? items[0]
        : items.join(", ");
  }
  return "";
}

/** "A; B" and "A, B" are the same list written two ways. */
function sameValue(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .split(/[;,]/)
      .map((t) => t.trim().replace(/\s+/g, " "))
      .filter(Boolean)
      .join("|");
  return norm(a) === norm(b);
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** XML 1.0 cannot carry most control characters, even escaped. */
function xmlSafe(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

/**
 * The packet with `edits` applied: each edited property is taken out wherever
 * it appears (as an element or as an attribute) and written once, in a
 * description of its own that declares the namespaces it uses. Returns null if
 * the packet has no RDF block to add to.
 */
function patchXmp(
  xml: string,
  edits: Partial<Record<Field, string>>,
  now: Date,
): string | null {
  let out = xml;
  const li = (v: string, lang = false) =>
    `<rdf:li${lang ? ' xml:lang="x-default"' : ""}>${escapeXml(xmlSafe(v))}</rdf:li>`;
  const added: string[] = [];
  for (const field of FIELDS) {
    const value = edits[field];
    if (value === undefined) continue;
    const name = `(?:${XMP_REMOVE[field]})`;
    out = out
      .replace(new RegExp(`\\s*<${name}(?:\\s[^>]*)?/>`, "g"), "")
      .replace(
        new RegExp(`\\s*<(${name})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`, "g"),
        "",
      )
      .replace(new RegExp(`\\s${name}=(?:"[^"]*"|'[^']*')`, "g"), "");
    if (!value) continue;
    if (field === "title")
      added.push(`<dc:title><rdf:Alt>${li(value, true)}</rdf:Alt></dc:title>`);
    else if (field === "author")
      added.push(`<dc:creator><rdf:Seq>${li(value)}</rdf:Seq></dc:creator>`);
    else if (field === "subject")
      added.push(
        `<dc:description><rdf:Alt>${li(value, true)}</rdf:Alt></dc:description>`,
      );
    else {
      const words = value
        .split(/[;,]/)
        .map((w) => w.trim())
        .filter(Boolean);
      added.push(
        `<pdf:Keywords>${escapeXml(xmlSafe(value))}</pdf:Keywords>`,
        `<dc:subject><rdf:Bag>${words.map((w) => li(w)).join("")}</rdf:Bag></dc:subject>`,
      );
    }
  }
  if (added.length) {
    const at = out.lastIndexOf("</rdf:RDF>");
    if (at < 0) return null;
    const block =
      `<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" ` +
      `xmlns:pdf="http://ns.adobe.com/pdf/1.3/">\n   ${added.join("\n   ")}\n  </rdf:Description>\n `;
    out = out.slice(0, at) + block + out.slice(at);
  }
  // The packet's own "last changed" dates, where it has them.
  const iso = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  for (const tag of [
    "xmp:ModifyDate",
    "xmp:MetadataDate",
    "xap:ModifyDate",
    "xap:MetadataDate",
    "pdf:ModDate",
  ]) {
    out = out
      .replace(
        new RegExp(`(<${tag}(?:\\s[^>]*)?>)[^<]*(</${tag}>)`, "g"),
        `$1${iso}$2`,
      )
      .replace(
        new RegExp(`(\\s${tag}=)(?:"[^"]*"|'[^']*')`, "g"),
        `$1"${iso}"`,
      );
  }
  return out;
}

// ---- Read -------------------------------------------------------------------

/** The time zone a PDF date was written in, if it names one other than UTC. */
function writtenOffset(raw: string | undefined): string {
  const m = raw && /([+-])(\d{2})'?(\d{2})?'?$/.exec(raw.trim());
  if (!m || (m[2] === "00" && (m[3] ?? "00") === "00")) return "";
  return ` (written as UTC${m[1]}${m[2]}:${m[3] ?? "00"})`;
}

function pdfVersion(lib: Lib, doc: PDFDocument, bytes: Uint8Array): string {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  const header = /%PDF-(\d\.\d)/.exec(head)?.[1] ?? "";
  // A catalog /Version overrides the header when it is later.
  const cat = doc.catalog.get(key(lib, "Version"));
  const named = cat instanceof lib.PDFName ? cat.decodeText() : "";
  return named > header ? named : header;
}

function xmpStreamOf(lib: Lib, doc: PDFDocument): PDFObject | undefined {
  const m = doc.catalog.get(key(lib, "Metadata"));
  const v = m instanceof lib.PDFRef ? doc.context.lookup(m) : m;
  return v instanceof lib.PDFStream ? v : undefined;
}

function readDoc(lib: Lib, doc: PDFDocument, bytes: Uint8Array): Reading {
  const ctx = doc.context;
  const info = dictOf(lib, ctx, ctx.trailerInfo.Info);
  const infoText = (name: string) =>
    (info && textOf(lib, info.get(key(lib, name)))) ?? "";

  const stream = xmpStreamOf(lib, doc);
  const xml = stream ? streamText(lib, stream) : "";
  const x = readXmp(xml);

  const fields = {} as Record<Field, string>;
  const conflicts: Properties["conflicts"] = [];
  for (const f of FIELDS) {
    const a = infoText(INFO_KEY[f]).trim();
    const b = xml ? xmpField(xml, f).trim() : "";
    fields[f] = a || b;
    if (a && b && !sameValue(a, b))
      conflicts.push({ field: f, info: a, xmp: b });
  }

  const facts: { label: string; value: string }[] = [];
  const add = (label: string, value: string | undefined) => {
    if (value && !facts.some((p) => p.label === label && p.value === value))
      facts.push({ label, value });
  };
  const rawDate = (name: string) =>
    info ? textOf(lib, info.get(key(lib, name))) : undefined;
  const infoDate = (name: string) => {
    const v = info && dateOf(lib, info.get(key(lib, name)));
    return v ? v + writtenOffset(rawDate(name)) : undefined;
  };
  add("Made with", infoText("Creator") || undefined);
  add("Made with", x.tool);
  add("Converted by", infoText("Producer") || undefined);
  add("Converted by", x.producer);
  add("Created", infoDate("CreationDate") ?? xmpDate(x.created));
  add("Last changed", infoDate("ModDate") ?? xmpDate(x.modified));
  // Anything else an app chose to write into Info, under its own name.
  const known = new Set([
    ...Object.values(INFO_KEY),
    "Creator",
    "Producer",
    "CreationDate",
    "ModDate",
  ]);
  if (info) {
    for (const [k, v] of info.entries()) {
      const name = k.decodeText();
      if (known.has(name)) continue;
      const text =
        textOf(lib, v) ?? (v instanceof lib.PDFName ? v.decodeText() : "");
      add(name, text.length > 200 ? text.slice(0, 197) + "…" : text);
    }
  }
  const version = pdfVersion(lib, doc, bytes);
  add("PDF version", version || undefined);

  return {
    properties: { fields, conflicts, facts, hasXmp: !!stream },
    findings: inspectDoc(lib, doc, bytes),
    pages: doc.getPageCount(),
  };
}

/**
 * What this document says about itself. `bytes` must be the file pdf-lib will
 * read, i.e. already decrypted.
 */
export async function read(bytes: Uint8Array): Promise<Reading> {
  const lib = await loadPart(() => import("pdf-lib"));
  const doc = await lib.PDFDocument.load(bytes, { updateMetadata: false });
  return readDoc(lib, doc, bytes);
}

// ---- Edit -------------------------------------------------------------------

export interface EditResult {
  bytes: Uint8Array;
  /** A fresh reading of the output. */
  after: Reading;
  /**
   * Edited fields whose old value is still somewhere in the file's metadata
   * under another name, such as a copyright or credit line. Those are other
   * properties that happen to say the same thing, so they are left alone and
   * reported, rather than removed on a guess.
   */
  lingering: Field[];
}

/** Thrown when the output doesn't say what it was asked to say. */
export class EditIncompleteError extends Error {
  readonly left: string[];
  constructor(left: string[]) {
    super(`not applied: ${left.join(", ")}`);
    this.left = left;
    this.name = "EditIncompleteError";
  }
}

/**
 * A copy of the PDF with `edits` applied. A field set to "" is removed. Only
 * the fields named in `edits` are touched; `now` becomes the "last changed"
 * date.
 */
export async function edit(
  bytes: Uint8Array,
  edits: Partial<Record<Field, string>>,
  now = new Date(),
): Promise<EditResult> {
  const lib = await loadPart(() => import("pdf-lib"));
  const doc = await lib.PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = doc.context;
  const pagesBefore = doc.getPageCount();

  const wanted: Partial<Record<Field, string>> = {};
  for (const f of FIELDS) {
    const v = edits[f];
    if (v !== undefined) wanted[f] = xmlSafe(v).trim();
  }

  const old = xmpStreamOf(lib, doc);
  const xml = old ? streamText(lib, old) : "";

  let info: PDFDict | undefined = dictOf(lib, ctx, ctx.trailerInfo.Info);
  // What each edited field said before, in either copy, to look for afterwards.
  const replaced: Partial<Record<Field, string[]>> = {};
  for (const f of FIELDS) {
    if (wanted[f] === undefined) continue;
    const was = [
      (info && textOf(lib, info.get(key(lib, INFO_KEY[f])))) ?? "",
      ...XMP_TAGS[f].flatMap((tag) => xmpItems(xml, tag)),
    ].map((v) => v.trim());
    replaced[f] = [...new Set(was)].filter(
      (v) => v.length >= 4 && !(wanted[f] as string).includes(v),
    );
  }
  if (!info) {
    info = ctx.obj({}) as PDFDict;
    ctx.trailerInfo.Info = ctx.register(info);
  }
  for (const f of FIELDS) {
    const v = wanted[f];
    if (v === undefined) continue;
    if (v) info.set(key(lib, INFO_KEY[f]), lib.PDFHexString.fromText(v));
    else info.delete(key(lib, INFO_KEY[f]));
  }
  info.set(key(lib, "ModDate"), lib.PDFString.fromDate(now));

  const left: string[] = [];
  let patched: string | null = "";
  if (old) {
    patched = xml ? patchXmp(xml, wanted, now) : null;
    if (patched === null) {
      left.push("xmp");
    } else {
      const fresh = ctx.stream(new TextEncoder().encode(patched), {
        Type: "Metadata",
        Subtype: "XML",
      });
      const at = doc.catalog.get(key(lib, "Metadata"));
      if (at instanceof lib.PDFRef) ctx.assign(at as PDFRef, fresh);
      else doc.catalog.set(key(lib, "Metadata"), ctx.register(fresh));
    }
  }
  if (left.length) throw new EditIncompleteError(left);

  // One version only: drop whatever nothing points at any more, which is
  // where earlier saves keep the values this one replaces.
  dropLeftovers(lib, ctx);

  const out = await doc.save({ updateFieldAppearances: false });
  const after = await read(out);

  for (const f of FIELDS) {
    const v = wanted[f];
    if (v === undefined) continue;
    if (
      after.properties.fields[f] !== v ||
      after.properties.conflicts.some((c) => c.field === f)
    )
      left.push(f);
  }
  if (after.findings.updates > 0) left.push("history");
  if (after.findings.orphans > 0) left.push("orphans");
  if (after.pages !== pagesBefore) left.push("pages");
  if (left.length) throw new EditIncompleteError(left);

  // Everything the metadata still says, to search for what was replaced.
  const rest = [decodeEntities(patched ?? "")];
  for (const [, v] of info.entries()) rest.push(textOf(lib, v) ?? "");
  const hay = rest.join("\n");
  const lingering = FIELDS.filter((f) =>
    (replaced[f] ?? []).some((v) => hay.includes(v)),
  );

  return { bytes: out, after, lingering };
}
