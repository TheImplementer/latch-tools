// pdf.js's own worker, with one thing added: it says when a download failed.
//
// pdf.js fetches character maps, symbol fonts, picture decoders and colour
// profiles from in here as a page needs them. When one can't be had it logs a
// warning, leaves the text or picture out, and reports success. A viewer can
// live with that. A tool that checks the page or saves it can't: see pdfWatch.ts.
//
// Everything else is untouched. This runs the same worker file every PDF tool
// uses, and passes each request and answer through as it was.

import { ASSETS } from "./pdfAssets";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

export type FromPdfWatch = { pdfWatch: "ready" | "lost" };
/** The first message this worker gets, before pdf.js is there to see it. */
export type ToPdfWatch = { colour: boolean };

const say = (pdfWatch: FromPdfWatch["pdfWatch"]) =>
  self.postMessage({ pdfWatch } satisfies FromPdfWatch);

const get = self.fetch.bind(self);
const watched: typeof get = async (...args) => {
  try {
    const response = await get(...args);
    if (!response.ok) say("lost");
    // Read it all here. A connection can also drop half way through a file, and
    // that only shows up in whoever reads it. Every one of these is small.
    const body = await response.arrayBuffer();
    if (response.ok) await runnable(String(args[0]), body);
    return new Response(body, { status: response.status, headers: response.headers });
  } catch (e) {
    say("lost");
    throw e;
  }
};
self.fetch = watched;

/**
 * A picture decoder can arrive and still be no use: Safari 26 can't run the
 * JPEG 2000 one. pdf.js then imports a copy in plain JavaScript, which doesn't
 * go through fetch, so make sure of that copy here. pdf.js gets the same one.
 */
async function runnable(url: string, body: ArrayBuffer) {
  if (!/\/(jbig2|openjpeg)\.wasm$/.test(url)) return;
  if (globalThis.WebAssembly?.validate(body)) return;
  const copy = new URL(url.replace(/\.wasm$/, "_nowasm_fallback.js"), self.location.href);
  await import(/* @vite-ignore */ copy.href);
}

/**
 * pdf.js reads these two with a blocking request that can't be watched like the
 * rest, so make sure of them now. They are cached for good, so it finds them
 * there. Together they are about 100 KB, needed by any PDF made for print.
 * Without them the colours are a little off, but nothing is missing.
 */
const colour = [`${ASSETS}wasm/qcms_bg.wasm`, `${ASSETS}iccs/CGATS001Compat-v2-micro.icc`];

self.addEventListener(
  "message",
  (e: MessageEvent<ToPdfWatch>) => {
    // Not a static import, which would run before the lines above.
    Promise.all([
      import(/* @vite-ignore */ workerUrl),
      ...(e.data.colour ? colour : []).map((url) => watched(url)),
    ]).then(
      () => say("ready"),
      () => say("lost"),
    );
  },
  { once: true },
);
