// Turns an email's HTML into something safe to put on screen.
//
// Three layers, any one of which would do most of the job:
//   1. Only known tags and attributes are kept, and every address that points
//      off this page is taken out.
//   2. The result is shown in an iframe whose sandbox allows no scripts.
//   3. That document carries a policy that forbids loading anything at all.
// So opening an email here can't run its code, and can't tell the sender it was
// opened, which is what the invisible pictures in many emails are for.

import type { Attachment, Email } from "./email";

const KEEP = new Set(
  "a abbr address article aside b bdi bdo big blockquote br caption center cite code col colgroup dd del dfn dir div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark nav ol p pre q s samp section small span strike strong sub sup table tbody td tfoot th thead time tr tt u ul var wbr".split(
    " ",
  ),
);
/** Removed with everything inside. Any tag in neither list loses only itself. */
const DROP = new Set(
  "script noscript style template iframe frame frameset object embed applet link meta base title head audio video source track canvas svg math input select textarea option datalist map area dialog portal".split(
    " ",
  ),
);
const ATTRIBUTES = new Set(
  "style class id width height align valign bgcolor border bordercolor cellpadding cellspacing colspan rowspan color face size dir lang alt title start type value nowrap hspace vspace noshade span clear text".split(
    " ",
  ),
);

export interface Prepared {
  /** Email CSS, already filtered. */
  css: string;
  /** The body element's attributes, as markup. */
  bodyAttributes: string;
  body: string;
  /** Pictures the email only linked to, which were not fetched. */
  remoteImages: number;
  /** Pictures inside the email that a browser can't draw. */
  unreadableImages: number;
  /** Pictures the message refers to that are neither online nor in the file. */
  missingImages: number;
  /** Attachments that are shown in the message. */
  inline: Set<Attachment>;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** What kind of picture this is, by its first bytes: many are sent mislabelled. */
export function imageType(b: Uint8Array): string {
  const s = String.fromCharCode(...b.subarray(0, 12));
  if (s.startsWith("\x89PNG")) return "image/png";
  if (s.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (s.startsWith("GIF8")) return "image/gif";
  if (s.startsWith("BM")) return "image/bmp";
  if (s.startsWith("RIFF") && s.slice(8) === "WEBP") return "image/webp";
  if (s.slice(4, 8) === "ftyp" && /avi[fs]/.test(s.slice(8))) return "image/avif";
  return "";
}

function dataUrl(bytes: Uint8Array, type: string): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(s)}`;
}

const SAFE_DATA = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif)[;,]/i;

export function prepareEmail(email: Email): Prepared {
  const out: Prepared = {
    css: "",
    bodyAttributes: "",
    body: "",
    remoteImages: 0,
    unreadableImages: 0,
    missingImages: 0,
    inline: new Set(),
  };
  if (!email.html) {
    out.body = `<div style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(email.text)}</div>`;
    return out;
  }

  const urls = new Map<Attachment, string>();
  const find = (cid: string): Attachment | undefined => {
    let id = cid;
    try {
      id = decodeURIComponent(cid);
    } catch {
      // Not encoded, then.
    }
    const same = (a: Attachment, b: string) => a.cid?.toLowerCase() === b.toLowerCase();
    return (
      email.attachments.find((a) => same(a, id)) ??
      // Some exports lose the id but keep the name it starts with.
      email.attachments.find((a) => !a.cid && a.name === id.split("@")[0])
    );
  };
  const byName = (path: string): Attachment | undefined => {
    let name = path.split(/[?#]/)[0].split(/[\\/]/).at(-1)!;
    try {
      name = decodeURIComponent(name);
    } catch {
      // Not encoded, then.
    }
    return email.attachments.find((a) => a.name.toLowerCase() === name.toLowerCase());
  };
  /** An address the page may show: a picture inside the email, or nothing. */
  const local = (raw: string): { url: string; why?: "remote" | "unreadable" | "missing" } => {
    const url = raw.trim();
    if (SAFE_DATA.test(url)) return { url };
    const byId = /^cid:/i.test(url);
    // Older Outlook emails give the attached picture's file name instead.
    if (byId || (url && !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url))) {
      const a = find(byId ? url.slice(4) : url) ?? (byId ? undefined : byName(url));
      if (!a?.bytes) return { url: "", why: "missing" };
      const type = imageType(a.bytes);
      if (!type) return { url: "", why: "unreadable" };
      out.inline.add(a);
      if (!urls.has(a)) urls.set(a, dataUrl(a.bytes, type));
      return { url: urls.get(a)! };
    }
    return { url: "", why: /^(?:https?:)?\/\//i.test(url) ? "remote" : "missing" };
  };
  /** For CSS that has been through the browser's parser, so url() is spelled one way. */
  const cssUrls = (css: string) =>
    css
      .replace(/url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*))\s*\)/gi, (_, a, b, c) => {
        const { url } = local(a ?? b ?? c ?? "");
        return url ? `url("${url}")` : "none";
      })
      // The text goes back inside a <style> element, so it mustn't close it.
      .replace(/<\//g, "<\\/");

  const doc = new DOMParser().parseFromString(email.html, "text/html");

  out.css = [...doc.querySelectorAll("style")]
    .map((s) => cssUrls(filterCss(s.textContent ?? "")))
    .join("\n");

  const attributes = (from: Element, to: Element) => {
    for (const { name, value } of [...from.attributes]) {
      if (!ATTRIBUTES.has(name)) continue;
      if (name === "style") {
        const css = cssUrls((from as HTMLElement).style.cssText);
        if (css) to.setAttribute("style", css);
      } else to.setAttribute(name, value);
    }
    const back = from.getAttribute("background");
    if (back) {
      const { url, why } = local(back);
      if (url) (to as HTMLElement).style.backgroundImage = `url("${url}")`;
      else if (why === "remote") out.remoteImages++;
    }
  };

  const target = document.implementation.createHTMLDocument("");
  const copy = (from: Node, to: Node) => {
    for (const node of [...from.childNodes]) {
      if (node.nodeType === Node.TEXT_NODE) {
        // Characters XML doesn't allow would stop the page being drawn.
        // eslint-disable-next-line no-control-regex
        to.appendChild(target.createTextNode(node.nodeValue!.replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "")));
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as HTMLElement;
      const tag = el.localName;
      if (DROP.has(tag)) continue;
      if (!KEEP.has(tag)) {
        copy(el, to);
        continue;
      }
      if (tag === "img") {
        const { url, why } = local(el.getAttribute("src") ?? "");
        if (url) {
          const img = target.createElement("img");
          attributes(el, img);
          img.setAttribute("src", url);
          to.appendChild(img);
          continue;
        }
        if (why === "remote") out.remoteImages++;
        if (why === "unreadable") out.unreadableImages++;
        if (why === "missing" && el.getAttribute("src")?.trim()) out.missingImages++;
        const alt = el.getAttribute("alt")?.trim();
        if (alt) {
          const stand = target.createElement("span");
          stand.setAttribute("style", "border:1px solid #bbb;padding:2px 6px;color:#555;font:13px Arial,sans-serif");
          stand.textContent = alt;
          to.appendChild(stand);
        }
        continue;
      }
      const made = target.createElement(tag);
      attributes(el, made);
      if (tag === "a") {
        const href = el.getAttribute("href")?.trim() ?? "";
        // Links go nowhere on screen. Pointing at one shows where it would
        // have gone, and the PDF keeps web and mail links working.
        if (/^(?:https?:|mailto:)/i.test(href)) {
          made.setAttribute("data-link", href);
          made.setAttribute("title", href);
          made.style.textDecoration ||= "underline";
          if (!el.style.color && !el.querySelector("font[color],[style*='color']") && !el.className)
            made.style.color = "#0b57d0";
        }
      }
      to.appendChild(made);
      copy(el, made);
    }
  };
  const body = target.createElement("body");
  attributes(doc.body, body);
  copy(doc.body, body);
  out.body = body.innerHTML;
  body.replaceChildren();
  out.bodyAttributes = /^<body([^]*)><\/body>$/.exec(body.outerHTML)?.[1] ?? "";
  return out;
}

/** Keep ordinary rules. Fonts, imports and dark-mode versions are dropped. */
function filterCss(css: string): string {
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(css.replace(/<!--|-->/g, ""));
  } catch {
    return "";
  }
  const walk = (rules: CSSRuleList): string =>
    [...rules]
      .map((r) => {
        if (r instanceof CSSStyleRule) return r.cssText;
        if (r instanceof CSSMediaRule)
          return /prefers-color-scheme:\s*dark/i.test(r.conditionText)
            ? ""
            : `@media ${r.conditionText} {\n${walk(r.cssRules)}\n}`;
        return "";
      })
      .join("\n");
  return walk(sheet.cssRules);
}

const POLICY =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
const BASE =
  "html{background:#fff;color-scheme:light}body{margin:0;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.45;color:#000;overflow-wrap:break-word}";

/** A whole document for an iframe's srcdoc. */
export function emailDocument(p: Pick<Prepared, "css" | "bodyAttributes" | "body">, padding = 0): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}">` +
    `<style>${BASE}html{padding:${padding}px}</style><style data-email>${p.css}</style></head>` +
    `<body${p.bodyAttributes}>${p.body}</body></html>`
  );
}

/** An iframe that shows an email and can do nothing else. */
export function emailFrame(html: string): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  // Without allow-scripts nothing in it runs. allow-same-origin only lets this
  // page measure it.
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.referrerPolicy = "no-referrer";
  frame.srcdoc = html;
  return frame;
}

export { escapeHtml };
