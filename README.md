# Latch Tools

**Private file tools that run entirely in your browser.** Convert, resize, and redact images and PDFs without uploading them anywhere — every byte is processed on your own device.

Live at **[latchtools.com](https://latchtools.com)**.

Most "free" online file tools upload your files to a server you can't see. Latch doesn't have a server that touches your files, because it doesn't need one — all the work happens client-side in JavaScript and WebAssembly. A page downloads more of its own code when you first use a tool, so stay connected while you work. Those are downloads of this site's files, and yours isn't part of the request.

## Don't take our word for it — verify it

The whole promise is _"your files never leave your device."_ You can check that against the source, and then against the requests your browser makes. There are no upload primitives anywhere in the app:

```bash
# Ways to send data out — all return nothing:
grep -rn "XMLHttpRequest" src/
grep -rn "FormData"       src/
grep -rn "sendBeacon"     src/
grep -rn "WebSocket"      src/

# Three hits, in src/lib/detect.ts, src/lib/rar.worker.ts and src/lib/reloadPage.ts — see below:
grep -rn "fetch("         src/
```

All three `fetch(` calls are a **GET for a static file on this site's own origin**: the face-detection model weights in [`public/models/`](public/models/), the WebAssembly file that reads RAR archives, and the page's own code, downloaded again when part of a tool didn't load. None has a request body. The tools that redact, check, sign and flatten PDFs, or take images out of them, also wrap `fetch` inside their PDF reader (`src/lib/pdfWatch.worker.ts`), only to notice when one of those static files didn't arrive.

The greps don't show everything the browser downloads. Tools also load code with dynamic `import()`, and start workers, when you first need them: the PDF reader when you open a PDF, a codec when you convert, JSZip when you save a batch. Those are GET requests for this site's own files too.

**Watch it happen.** Open your browser's network panel on [latchtools.com](https://latchtools.com) and use a tool with a file that isn't private. You should see GET requests to latchtools.com for code, fonts and models, plus Cloudflare's analytics script and its POST reports to `/cdn-cgi/rum`, described below. Nothing in either carries your file.

**What the tests cover.** [`tests/page-claims.spec.ts`](tests/page-claims.spec.ts) redacts a PDF, looks for faces and unpacks a RAR, and checks that every request is a GET with no body, to this origin, with no file name in it. The tests run against a local build, which doesn't have the analytics script, so they say nothing about that part. For the live site, use the network panel.

The only external URLs referenced in the codebase are `schema.org` and `w3.org` (XML/JSON-LD namespace identifiers — not network requests), the site's own canonical URLs, and documentation links in comments and page copy.

**The bundled libraries, in fairness.** Greps over `src/` cover the code this project wrote, so it's worth being straight about the libraries that contain network code of their own. The PDF tools use Mozilla's [pdf.js](https://github.com/mozilla/pdf.js), which can load a document either from a URL or from bytes you hand it. We always hand it bytes we already hold ([`src/lib/pdf.ts`](src/lib/pdf.ts)), so that path is never used. What it does fetch is its own static assets — the worker, the JBIG2/JPEG 2000/colour decoders, character maps and font data — and all of them are served from this origin out of [`public/pdfjs/`](public/pdfjs/), never a CDN, for the same reason the ONNX runtime binary is. A Playwright test asserts that a full redaction round-trip makes **no off-origin request of any kind**; `npm test` runs it in both Chromium and WebKit. The TIFF tools take their JPEG decoder and fax code tables from [utif2](https://www.npmjs.com/package/utif2), which also includes a helper that loads images by URL. We never call it ([`src/lib/tiff.ts`](src/lib/tiff.ts)), and the TIFF tests check that nothing leaves the origin either. The email tools parse `.eml` files with [postal-mime](https://www.npmjs.com/package/postal-mime), which has no network code; an email's own HTML is shown in a sandboxed frame that can neither run scripts nor load anything ([`src/lib/emailHtml.ts`](src/lib/emailHtml.ts)). The WebAssembly codecs' loaders can fetch too, and what they fetch is their own `.wasm` file from this site.

**Face detection runs on your device too.** Most tools that offer automatic face blurring upload your photo to a server to find the faces. This one downloads a small open-source model ([YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet), MIT) into your browser instead and runs it locally, so the image still never moves. The ONNX runtime's WebAssembly binary is self-hosted for the same reason — it is served from this origin, never a CDN.

**One third-party script: Cloudflare Web Analytics.** latchtools.com runs Cloudflare's cookieless Web Analytics, which Cloudflare adds to pages at the edge (it isn't in this repo, so local builds and the tests don't load it). It sends short reports while a page is open and when you leave it. They hold the page address, referrer, browser and OS version, load timings and page size, memory use in some browsers, how quickly the page responded and which part of the page was involved, and a random per-load ID. They hold nothing from your files, and no tool puts file details in the URL. It sets no cookies and stores nothing in the browser. The [privacy policy](https://latchtools.com/privacy-policy/) lists what the reports contain. Apart from that script, everything the site loads, from fonts to codecs, is served from its own origin.

## Tools

**Convert** — HEIC→JPG/PNG · PNG↔JPG · WebP↔JPG/PNG/AVIF · AVIF→JPG/PNG/WebP · PNG/JPG→AVIF · JPEG&nbsp;XL (JXL↔PNG/JPG, PNG/JPG→JXL) · SVG→PNG/JPG · JFIF→JPG/PNG/WebP · TIFF→JPG/PNG · Canon CR2/CR3→JPG · GIF→MP4 · GIF→PNG/JPG frames

**Email files** — open EML, Outlook MSG and OFT, and winmail.dat · save attachments · save the email as a searchable PDF

**GIFs** — change the speed · compress, resize or drop frames

**Redact & protect** — [view](https://latchtools.com/exif-viewer/) and remove photo metadata · blur faces (with on-device auto-detection) · blur license plates · pixelate regions · black-box redaction · [redact PDFs](https://latchtools.com/redact-pdf/)

**PDF pictures** — [take the images out of a PDF](https://latchtools.com/extract-images-from-pdf/) as JPG or PNG

**Archives** — [RAR to ZIP](https://latchtools.com/rar-to-zip/), including locked and split archives

**Utilities** — resize images · image↔Base64

## How it works

- **No backend touches files.** There is no upload endpoint, no proxy, no file-handling server. The site is fully static.
- **Image codecs are WebAssembly**, run in the browser: AVIF and JPEG&nbsp;XL via [jSquash](https://github.com/jamsinclair/jSquash), HEIC via [heic2any](https://github.com/alexcorvi/heic2any), EXIF parsing via [exifr](https://github.com/MikeKovarik/exifr).
- **Blur, pixelate and black box are not equally strong.** All three are re-rendered at the image's full resolution on export and baked into the pixels, so there is no overlay to peel back. A solid black box replaces what it covers. Blur and pixelation keep an average of it, and short, predictable text such as an account number or a plate can sometimes be worked out from that. Use the black box for anything that identifies someone. The effect applies to every box in the job, not one at a time. See [`src/lib/regions.ts`](src/lib/regions.ts) for the effects and [`src/lib/redact.ts`](src/lib/redact.ts) for the image tools.
- **PDF redaction destroys the text layer**, rather than covering it. A black rectangle drawn in a PDF editor leaves the words underneath in the file, where copy-paste and text extractors still find them. Here each page is rendered to a canvas, the bars are composited into those pixels, and the PDF is rebuilt from the rasters with [pdf-lib](https://github.com/Hopding/pdf-lib) — so there is no text layer left to recover. See [`src/lib/pdfRedact.ts`](src/lib/pdfRedact.ts).
- **Face detection is local**, via [ONNX Runtime Web](https://onnxruntime.ai/docs/tutorials/web/) with self-hosted WebAssembly and the MIT-licensed YuNet model. Detected boxes are only ever _proposals_ — you review, adjust and delete them, and nothing is exported until you press the button. See [`src/lib/detect.ts`](src/lib/detect.ts) and [`public/models/NOTICE.md`](public/models/NOTICE.md).
- **Heavy libraries are lazy-loaded** when a tool first needs them, usually when you choose a file, so pages stay fast.
- **ZIP packaging** for batch downloads happens in-browser via [JSZip](https://github.com/Stuk/jszip).

## Tech stack

- **[Astro](https://astro.build)** — static site output, zero client JS except each tool's own logic
- **TypeScript**
- **[Cloudflare Pages](https://pages.cloudflare.com)** — static hosting

## Development

```bash
npm install
npx playwright install chromium webkit   # once, for the tests

npm run dev        # dev server at localhost:4321
npm run build      # build static site to ./dist
npm run preview    # preview the production build
npm test           # Playwright, Chromium + WebKit
npx astro check    # TypeScript + Astro type-check
npm run lint       # ESLint
```

`npm test` builds the site and drives it in two engines. The headline case proves
the product claim rather than the UI: it generates a PDF containing a known
string, checks the string really is extractable from that input, redacts it, and
then asserts the string is absent from the exported file, that no page has any
text left at all, and that the bar is genuinely black where it was drawn.

## Project layout

```
src/
  pages/        one .astro file per tool (e.g. heic-to-jpg.astro)
  layouts/      shared page shell
  components/   header, footer, redaction widget, etc.
  lib/
    regions.ts  drag-a-box editing + the blur / pixelate / black-box effects
    redact.ts   the image tools' file queue and export
    pdfRedact.ts  the PDF tool: pages in, one flattened PDF out
    pdf.ts      pdf.js setup, with every asset served from this origin
  styles/       global tokens + theme
scripts/        build-time OG image generation, pdf.js asset sync
tests/          Playwright specs + fixture generators
```

Each tool page is self-contained: drop zone, client-side processing, and one-click download, following a consistent structure across the site.

## License

[MIT](LICENSE) © 2026 Latch Tools

The RAR to ZIP tool reads archives with UnRAR by Alexander Roshal, which has [its own licence](public/licenses/unrar.txt): free to use for handling RAR files, but not for making a RAR archiver.
