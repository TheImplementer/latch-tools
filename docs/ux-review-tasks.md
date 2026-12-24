# Latch Tools UX review tasks

Based on the 23 December 2026 review of [latchtools.com](https://latchtools.com/) and commit `31fc3cf`. Line numbers refer to that commit. Implemented on the `ux/integration` branch on 24 December 2026.

**Status.** Ticked tasks are built and covered by the test suite in Chromium and WebKit where a test can cover them. F2 and F3 were reviews only: the site has no paid plan and no ads. Two tasks are partly done:

- **10.8:** the sizes, radii, labels and contrast are in place. Spacing isn't on the 4 px scale everywhere.
- **10.11:** duplicated panel, FAQ and prose rules and unused aliases are gone. Some page headings still set their own size, two pages keep local rules that differ from the shared ones, and no breakpoints were merged.

Still to check by hand: Safari on a real Mac and iPhone, touch on a real screen, screen readers, and real Windows high contrast.

**Start with B01.** A PDF can have zero selectable text and still show a name in the wrong place. Keep separate tests for text removal and visual coverage. The existing 116 focused tests passed during the review, including the same-position copy case.

## How to use this list

Each checkbox is one task. Its ID stays stable if priorities change. The final sentence gives a way to verify the work. Approve a batch or a smaller set of IDs independently.

- **P0** prevents loss of redactions. **P1** addresses a misleading result, trust claim, missing output or blocked task. **P2** improves usability, accessibility or maintainability. **P3** covers refinements and future options.
- **Quick** means the change itself was estimated at under an hour, excluding full verification. **Design** marks a proposed design choice. **Optional** requires a separate product decision.
- Keep the current routes. **Search review** flags changes that need review alongside FAQ, HowTo or SoftwareApplication data. No title or H1 change is proposed.

| Batch | Outcome | Start here |
| --- | --- | --- |
| [B01](#b01-preserve-existing-redactions) | Preserve existing redactions | First release priority |
| [B02](#b02-finish-with-the-right-file) | Finish with the right file | Independent of the larger editor redesign |
| [B03](#b03-find-the-right-tool) | Find the right tool | Start with the hidden-row fix |
| [B04](#b04-make-privacy-and-file-claims-verifiable) | Make privacy and file claims verifiable | Correct disconnect advice first |
| [B05](#b05-make-edits-reversible) | Make edits reversible | Extend B01's bulk undo |
| [B06](#b06-review-and-verify-the-copy) | Review and verify the copy | Reuse B02's result and focus handling |
| [B07](#b07-edit-precisely-on-phone-and-desktop) | Edit precisely on phone and desktop | Share geometry with keyboard and touch controls |
| [B08](#b08-preserve-every-converter-output) | Preserve every converter output | Fix ZIP collisions independently of the redesign |
| [B09](#b09-consolidate-converters) | Consolidate converters | Pilot before restyling the copied pages |
| [B10](#b10-simplify-the-directory-and-shared-layout) | Simplify the directory and shared layout | Keep B03 search behaviour under test |

## B01 Preserve existing redactions

**Reproduction on `/redact-pdf/`.** Make a two-page PDF with “Jane Example” at different heights. Find the name, visit page 1, press **Copy boxes to all pages**, then open page 2 and export. During review the copied bar landed on white space, the second name became visible, and the button still showed 2/2. The checker correctly found no underlying text. The analogous image replacement was found in code.

- [x] **01.1 · P0 · Add a displaced-target regression test.** Extend `tests/fixtures.ts` and `tests/redact-pdf.spec.ts:152-165`. Include the two names, a repeated header, a separate manual box on page 2 and an uncovered control row. Demonstrate the failure before fixing it. After export, sample both name regions and the manual box, verify the control is still readable and assert zero text items on every page.
- [x] **01.2 · P0 · Preserve destination boxes in PDFs.** In `src/lib/pdfRedact.ts:898-913`, merge independent copies rather than assigning over the destination array. Preserve existing Find IDs and manual boxes. Copy twice and confirm the second press adds no duplicates. Removing a found group must leave unrelated manual bars in place.
- [x] **01.3 · P0 · Preserve destination boxes in image batches.** Apply the same rule in `src/lib/redact.ts:334-344`. Extend `tests/redact-image.spec.ts` with two synthetic images marked at different positions. Verify both downloaded images retain their original coverage after copying.
- [x] **01.4 · P0 · Undo a bulk copy in one action.** In both controllers, record the affected destinations and their prior state. A single Undo must restore all previous regions, Find associations and counts without changing the source. Include a repeated-copy no-op in the test.
- [x] **01.5 · P1 · Explain what will be copied.** In `src/components/RedactWidget.astro:161-173` and the controllers, state whether the command copies one selected box or all boxes and how many destinations it affects. Flag mixed sizes and orientations for review. Test a portrait/landscape pair. **Search review** if the command name changes, including `src/pages/redact-pdf.astro:25,152`.

## B02 Finish with the right file

The desktop PDF result and phone bank result put Download roughly 290 px above the viewport after a long Find panel collapsed. The browser focused the page body. Marking only page 2 also produced an untouched page 1 preview.

- [x] **02.1 · P1 · Bring the result into view.** Update `src/lib/regions.ts:116-119`, `src/lib/pdfRedact.ts:551-566` and `src/components/RedactWidget.astro:219-240`. Focus the newly visible heading, then scroll only as needed. Put the primary action above a tall preview on narrow screens. With Find expanded, confirm the heading and Download are visible without scrolling back at both test widths.
- [x] **02.2 · P1 · Quick · Name the output and count marked pages accurately.** Use `result.name`, `markedPages()` and the actual byte size in `src/lib/pdfRedact.ts:515-518,563-566`. Test a page-2-only edit. The result should say “1 box on 1 of 2 pages” and display the same `-redacted.pdf` filename offered to the browser.
- [x] **02.3 · P1 · Preview a marked page.** Adapt `src/lib/pdfRaster.ts:85-98,132-141` and `src/lib/pdfRedact.ts:551-562` so the initial preview shows the first changed page with its page number. Keep other raster callers working and avoid holding all full-size canvases in memory.
- [x] **02.4 · P1 · Distinguish creating a copy from downloading it.** Update `src/components/RedactWidget.astro:179-182,229-239` and `src/lib/pdfRedact.ts:925-927`. Use “Create redacted PDF”, then “Download redacted PDF”. After the click, show “Download started”, the filename and a repeat action. Verify the original remains available and no success message claims a confirmed disk save. **Search review** for the instructions on all five PDF redaction pages.
- [x] **02.5 · P2 · Quick · Restore the original heading on reset.** Replace the hard-coded title in `src/lib/pdfRedact.ts:853-866` with the initial component heading. After “Do another” on the bank page, confirm “Redact your statement” returns, Browse has focus, and choosing the same file starts a clean job.
- [x] **02.6 · P1 · Recover from a failed or stopped export.** Preserve the existing Stop behaviour in `src/lib/pdfRedact.ts:505-534`. Announce the outcome, return focus to the editor, and keep boxes and page position. Cancel a multipage export, then successfully retry with the same marks.

## B03 Find the right tool

- [x] **03.1 · P1 · Quick · Respect hidden search rows.** Add `.tool-row[hidden] { display: none; }` alongside `src/styles/global.css:1670`. In a new homepage Playwright test, count visible links rather than hidden attributes. Before adding aliases, “number plate” should show one match instead of 16 and “iphone photo” two instead of 25. Clearing the query restores all groups.
- [x] **03.2 · P2 · Match everyday terms and guides.** Extend `src/pages/index.astro:195-213` to normalise punctuation, case and whitespace and match tokens across names, formats and aliases. “hide text” should offer PDF and image redaction, “docx” the Word guide, and “redcat” a correction and useful links. Preserve plate and iPhone matches.
- [x] **03.3 · P2 · Quick · Give empty searches a way out.** Replace the dead end at `src/pages/index.astro:140` with a clear-search action and direct PDF, image and Word help links. Remove the redundant introduction at line 40. Announce the visible count with a polite status. Confirm an unmatched query leaves keyboard-accessible options.
- [x] **03.4 · P2 · Quick · Fix mobile menu focus order.** Place the disclosure button before the links in `src/components/Header.astro:18-31`. Check Tab, Shift+Tab, Escape, outside click and resizing past 760 px. The first Tab after opening should reach Redact PDF.
- [x] **03.5 · P2 · Quick · Send 404 visitors directly to tools.** Change `src/pages/404.astro:40` to `/#tools`. Extend `tests/not-found.spec.ts` to check the destination. Keep HTTP 404 and noindex behaviour.
- [x] **03.6 · P2 · Align the Tools breadcrumb with All tools.** Update the shared page layout or page templates starting at `src/pages/redact-pdf.astro:116` and `src/pages/heic-to-jpg.astro:74`. Verify the directory opens below the sticky header. Preserve the home canonical and breadcrumb entity URL.

## B04 Make privacy and file claims verifiable

**Cold-offline check.** Load a fresh browser context online, wait for the initial controller, then disconnect before selecting a synthetic file. During the review, manual image redaction, several native conversions, resizing and Base64 worked. PDF, HEIC, WebP output, AVIF/JXL encoding, GIF, email, TIFF, Canon, RAR, metadata inspection and automatic face finding needed more assets. A ZIP could fail after two successful local conversions.

- [x] **04.1 · P1 · Quick · Correct About.** Replace the offline and speed absolutes at `src/pages/about.astro:39-48`. Explain that files stay on-device and tools may download more code on first use or when saving a batch. The instructions should never tell someone to disconnect before their first job.
- [x] **04.2 · P1 · Search review · Correct sensitive-document FAQs.** Check `src/pages/` files `redact-pdf.astro:49,277`, `redact-bank-statement.astro:85`, `redact-tax-return.astro:74`, `redact-outlook-email.astro:106`, `subject-access-request-redaction.astro:90`, `check-pdf-redaction.astro:67`, `flatten-pdf.astro:64,308` and `remove-metadata-from-pdf.astro:43`. Remove disconnect instructions from visible and generated answers. Verify both representations in built HTML.
- [x] **04.3 · P1 · Search review · Audit remaining offline claims.** Start with `src/pages/heic-to-jpg.astro:41,269`, `blur-image.astro:27` and `webp-a-png.astro:42,252,304`. Search for “offline”, “disconnect”, “switch off”, “sin conexión” and “Wi-Fi”. Check native single-file processing separately from workers, codecs and ZIP. Keep accurate claims specific to the operation.
- [x] **04.4 · P1 · Quick · Correct the public verification instructions.** Update `README.md:7-32` and `src/pages/privacy-policy.astro:64-82`. Account for static fetches in `src/lib/detect.ts:359` and `src/lib/rar.worker.ts:35`, dynamic imports and edge-injected analytics. Remove the fixed report timing. Verify the explanation against a fresh network trace and distinguish local test coverage from production.
- [x] **04.5 · P2 · Design · Put proof beside the picker.** In `src/components/TrustPill.astro:7-14` add one unobtrusive “How it works” disclosure linking to About, Privacy and the source/tests. In `src/pages/about.astro:57-69` identify the maintainer by their existing public handle and show a contact. A keyboard user should be able to inspect this before choosing a file without losing their place.
- [x] **04.6 · P1 · Search review · Explain bank detection limits.** Update `src/pages/redact-bank-statement.astro:17,63-65,198-230` and the bank label in `src/lib/findPatterns.ts:49-51,205-225`. Explain UK sort-code and eight-digit account cues. Suggest exact search and manual review for other numbers, including US routing details. Keep the existing bank, IBAN and card defaults. Verify a labelled UK example, a longer US example and a scan.
- [x] **04.7 · P2 · Quick · Distinguish blur, pixelation and solid cover.** Update `src/lib/redact.ts:306-315,830-840` and `README.md:54`. Explain that changing effect applies to all boxes. Name the output and recommend solid cover for sensitive identifiers. Check all three effects and the count of unmarked images omitted from export.
- [x] **04.8 · P2 · Clarify flattening.** Replace “nothing can be edited” in `src/pages/index.astro:61` using the distinction already made in `src/pages/flatten-pdf.astro:273`. Verify the directory explains that flattening fixes fields and keeps content, while redaction removes covered detail.
- [x] **04.9 · P1 · Search review · Distinguish new PDF properties from source metadata.** Update `src/lib/checkRedaction.ts:343-374`, `src/components/CheckReport.astro:28` and `src/pages/redact-pdf.astro:94,189,313`. Report actual property types. Test newly generated producer and date fields without an author, then an input with an author. Only the second should mention an author.
- [x] **04.10 · P1 · Handle an unavailable reader honestly.** Catch controller and module failures in `src/components/RedactWidget.astro:684-702`, `SignWidget.astro:1195-1200`, `PdfToolWidget.astro:257-277` and `src/lib/pdfRedact.ts:370-396`. Protect early drops and avoid an active-looking picker until it can accept input. Block a module request and verify a reconnect/retry message, distinct from corrupt-file and password states.
- [x] **04.11 · P2 · Explain disabled JavaScript.** Add shared fallback copy through `src/layouts/Layout.astro:40-42` or the tool shell. With scripts disabled, users should still reach static links and see why editing and search are unavailable. Keep guides readable.

## B05 Make edits reversible

- [x] **05.1 · P1 · Replace last-box removal with edit history.** In `src/lib/regions.ts:436-579`, `src/lib/pdfRedact.ts:880-896` and `src/lib/redact.ts:317-329`, record one change per committed draw, move, resize, delete or clear. Reuse B01's bulk operation handling. Moving a box then undoing must restore its position without deleting any box.
- [x] **05.2 · P1 · Keep Find in sync with the document.** Recalculate counts, result rows and warnings from current regions after every edit in `src/lib/pdfRedact.ts:625-692,803-825`. Test deleting one match, removing a group, clearing a page, undoing each and starting a second file. No stale count or prior search term should survive reset.
- [x] **05.3 · P2 · Make group actions explicit.** Replace the first-page-only jump and ambiguous × at `src/lib/pdfRedact.ts:639-677` with previous/next occurrence controls and a named group action such as “Remove all 5 boxes”. Verify repeated and wrapped names can be reviewed across pages without losing unrelated marks.
- [x] **05.4 · P2 · Keep page navigation stable.** Update `src/lib/pdfRedact.ts:257-294` so thumbnails retain focus and display current bars or are explicitly identified as original previews. Add Previous, Next and page-number navigation. Check first and last pages, long files and focus after an edit.

## B06 Review and verify the copy

- [x] **06.1 · P1 · Search review · Add a coverage review before export.** In `src/components/RedactWidget.astro:175-219` and `src/lib/pdfRedact.ts:225-240,803-825,915`, distinguish marked, unmarked, unreadable and unsearched pages. Provide jumps back to editing. A page with one box must never count as fully reviewed merely because it has a mark. Test a mixed scan and interrupted search.
- [x] **06.2 · P1 · Explain the cost of rebuilding every page.** Bring the trade-off from `src/pages/redact-pdf.astro:201-209` into review. Mention loss of selection, search and screen-reader text, possible growth and loss of original password protection when applicable. At `src/components/RedactWidget.astro:145-151`, label Standard and High by use as well as DPI. Check both qualities and a locked input.
- [x] **06.3 · P1 · Allow another look before sharing.** Reuse the Keep editing approach in `src/components/SignWidget.astro:187-195` for redaction. After creating the copy, let people inspect its pages, return to their marks and create a replacement. Confirm a superseded Blob cannot be downloaded as the latest result.
- [x] **06.4 · P1 · Link the correct copy to the checker.** Add a link from `src/components/RedactWidget.astro:219-240` to `/check-pdf-redaction/` beside the new filename. Explain that a clean text check still requires visual review. Verify a simple overlay is flagged, the rebuilt PDF has no text and no file details are placed in a URL.
- [x] **06.5 · P3 · Optional · Check the generated Blob in memory.** Reuse `src/lib/pdf.ts:73-91` after export to compare page counts and inspect text items on every page. Distinguish success, failure and incomplete verification. Test all three outcomes, keep edits available and never claim the check detects visibly missed details.
- [x] **06.6 · P2 · Put related help at the decision point.** Move the checker link in `src/pages/unredact-pdf.astro:119,293` near the initial answer. Reuse `src/pages/eml-to-pdf.astro:133` after Save as PDF in `src/components/EmailWidget.astro:471`. Identify the saved PDF, separate attachments and link to Outlook redaction. Keep both reversal guides explanatory.

## B07 Edit precisely on phone and desktop

A 390 px phone showed only about 290 px of usable paper. On desktop the primary action could begin at y=1,225 in an 850 px viewport. Test actual document content as well as the empty state.

- [x] **07.1 · P2 · Quick · Enlarge Find controls.** In `src/components/FindPanel.astro:76-87,110-119,214-215`, use a 16 px input and at least 44 px hit areas around small actions on touch screens. Verify labels, focus and removal targets at 390 px in both themes.
- [x] **07.2 · P1 · Implement bounded zoom and pan.** Extend the letterboxed coordinate mapping in `src/lib/regions.ts:303-332` with Fit width, zoom in/out and pan. Keep a single transform for drawing, handles and hit testing. Verify the exported rectangle covers the same target after zoom, pan and resize on portrait and landscape pages.
- [x] **07.3 · P1 · Separate scrolling from drawing.** In `src/components/RedactWidget.astro:292-302,473-520`, offer explicit Move page and Draw modes. Limit touch interception to intentional editing. Check that scrolling from the paper does not create a mark and returning from Find shows the selected match.
- [x] **07.4 · P1 · Support a fully keyboard-created box.** Extend `src/lib/regions.ts:552-579` and `src/components/RedactWidget.astro:110-125` with Add box, focusable region selection, fine movement, width/height adjustment, delete and undo. Complete a scanned-page redaction without a pointer or Find. Verify the exported pixels.
- [x] **07.5 · P2 · Design · Keep editing actions reachable.** Adjust `src/components/RedactWidget.astro:521-560`. Put page and edit controls near the paper, constrain Find results and keep Review visible. On phones move Start over away from the main action without making it unreachable. Check a long list, an on-screen keyboard and safe-area padding.
- [x] **07.6 · P2 · Bound preview and export memory.** In `src/lib/pdfRedact.ts:400-445`, prioritise the active page, then build remaining previews with cancellation. Check projected dimensions before allocating in `src/lib/pdf.ts:149-155` and `src/lib/pdfRaster.ts:111-129`. A synthetic oversized page should get a lower-resolution option or a useful error with marks preserved.
- [x] **07.7 · P2 · Reuse precision controls for signing.** Share zoom, navigation and reversible placement with `src/components/SignWidget.astro:102-155` while preserving `src/lib/pdfSign.ts:748-822`. Use “Choose image” for a local signature. Test drawn, typed and imported synthetic signatures and confirm selectable source text remains.

## B08 Preserve every converter output

**Reproduction on `/jfif-to-jpg/`.** Drop `sample.jif` and `sample.jfif` together. The review saw two rows named `sample.jpg` and one entry in the ZIP. Use two visibly different synthetic images in the regression test so both payloads can be verified.

- [x] **08.1 · P1 · Allocate unique filenames once.** Extract the case-insensitive logic from `src/components/TiffWidget.astro:439-449`. Apply it first to `src/pages/jfif-to-jpg.astro:603,701-706` and `heic-to-jpg.astro:583-589,688-701`. Verify two unique archive entries and matching names on screen and individual downloads.
- [x] **08.2 · P1 · Cover the other ZIP writers.** Audit all `zip.file(r.name` callers, including `src/lib/redact.ts:854-865`, and migrate collision-prone paths to the shared allocator. Test case-only differences, pre-existing numbered suffixes and repeated names. The archive count must equal the displayed successful output count.
- [x] **08.3 · P1 · Account for every input.** Replace silent filtering and truncation in the copied queues starting at `src/pages/heic-to-jpg.astro:465-485`. Show added, rejected, duplicate and over-limit counts with reasons. Keep distinguishing filename ends visible. Verify 12 long names, a mixed-type selection and a 10-file cap at phone width.
- [x] **08.4 · P1 · Recover from failed packaging.** Catch ZIP import and generation failures in `src/pages/jfif-to-jpg.astro:701-711` and the shared download path. Show progress while packing and preserve individual Save buttons. Block JSZip after two conversions and confirm no output is lost or falsely reported as downloaded.
- [x] **08.5 · P1 · Distinguish module failures from damaged files.** Start with `src/pages/heic-to-jpg.astro:575-598,710-743` and `gif-compressor.astro:824-849`. Separate loading, decoding and encoding errors. Render filenames as text, show one error and hide “Remove & continue” if nothing remains. Compare a blocked module, corrupt file and unsupported type.
- [x] **08.6 · P2 · Qualify lossless and format claims.** At `src/pages/gif-compressor.astro:349,901-922`, stop describing the result as lossless when resizing or dropping frames. Explain JFIF re-encoding by its quality setting and distinguish decoded HEIC pixels from camera originals in `heic-to-png.astro:257`. Test the half-size GIF and first-image-only HEIC paths. **Search review** where answers change.
- [x] **08.7 · P2 · Match visible limits to validation.** Surface Canon's 200 MB per-file limit from `src/components/CanonRawWidget.astro:118-119`, SVG limits at `src/pages/svg-to-png.astro:130,153,478-480` and GIF's pixel cap at `gif-compressor.astro:732-734`. Correct “any size” at `index.astro:135-136`. Verify each boundary and preserve the already-correct HEIC limit of ten files at 50 MB each.
- [x] **08.8 · P2 · Clarify metadata and output format changes.** At `src/pages/remove-exif.astro:700-735`, report when original inspection failed separately from re-encoding success. At `src/lib/redact.ts:645-661,750-759`, align the picker and supported formats and label PNG output for non-JPEG images. Check the downloaded extension against the actual MIME type in WebKit.

## B09 Consolidate converters

The review found 21 close copies including Spanish, plus two longer SVG variants. Extract the shared workflow before a site-wide converter restyle. Preserve specialised codecs, workers and option controls.

- [x] **09.1 · P2 · Capture the existing pilot behaviour.** Add HEIC and JFIF Playwright coverage based on `tests/dropzone.spec.ts` and `tests/webp-converters.spec.ts`. Cover one file, a batch, changed quality, cancellation, bad input, download, same-file reset and keyboard completion. Assert heavy codecs stay off the initial request list.
- [x] **09.2 · P2 · Extract the shared shell and queue.** Create `src/components/ConverterWidget.astro` and a typed controller in `src/lib/`. Reuse `src/lib/dropzone.ts:54-106`, B08 naming and download helpers, and the error focus pattern from `src/components/EmailWidget.astro:194-201`. Move JFIF to JPG first. Check the drag prompt resets after a successful drop and the page retains its search content.
- [x] **09.3 · P2 · Migrate HEIC to JPG.** Keep literal lazy codec imports and the labelled quality scale from `src/pages/heic-to-jpg.astro:124-136,619-632`. Confirm 92% default, per-file Save, named ZIP, before/after sizes and reset. Decide whether to retain changed quality between jobs and make the current value clear.
- [x] **09.4 · P2 · Move native and WebP converters in small groups.** Start at `src/pages/png-to-jpg.astro` and `webp-to-png.astro`. Preserve background choices, transparency, animated-format caveats and the WebKit path in `src/lib/webpEncode.ts:12-45`. Verify each input/output pair before deleting its old controller.
- [x] **09.5 · P2 · Move the remaining codec and SVG variants.** Migrate HEIC to PNG, AVIF and JPEG XL separately from SVG. Preserve WASM loading and dimension previews in `src/pages/svg-to-png.astro:478-482,607`. Check output dimensions, transparency and lazy requests. Retain dedicated TIFF, Canon and RAR workers.
- [x] **09.6 · P2 · Move Spanish strings out of processing code.** Replace the copied controller in `src/pages/webp-a-png.astro` with the shared widget and translated labels, errors and plurals. Keep the reciprocal English, Spanish and x-default links at lines 87–89 and `webp-to-png.astro:85-87`. Verify both languages through download and reset.
- [x] **09.7 · P2 · Standardise the remaining tool states.** Use the named status from `src/components/EmailWidget.astro:116-123`, GIF's Change settings and PDF's Stop where appropriate. Distinguish loading from measurable work and only offer cancellation that works. Verify new input after an error, focus, progress announcements and first-only notices for email and GIF.

## B10 Simplify the directory and shared layout

The 375 px homepage measured 11,216 px tall. The working comparison started around y=8,471. Keep redaction first and give converters a direct, searchable route.

- [x] **10.1 · P2 · Build one tool catalogue.** Replace parallel lists in `src/pages/index.astro:48-140` and `src/components/Footer.astro:15-104` with typed records in `src/data/tools.ts`. Include stable ID, route, locale, group, order, aliases, format, purpose, related IDs and guide/tool type. Compare all current destinations before and after. Keep suggestion email outside search results.
- [x] **10.2 · P2 · Design · Move the example near the promise.** Reuse `src/pages/index.astro:144-188` after the hero. On phones show one fictional statement with two labelled copy outcomes. Label it as an illustration of output. Preserve the headline, main actions and a direct `/#tools` jump. Verify the example appears before the directory and works without selecting text.
- [x] **10.3 · P2 · Design · Shorten the directory and footer.** Keep PDF, bank, tax, Outlook, SAR, image and check in the first group. Follow with photo privacy, PDF tasks, image conversion, email, GIFs, archives/utilities and guides. Put long tails in native disclosures with real links. Expand matching groups during search. Preserve `#redact`, `#how` and `#tools`. Check static navigation with JavaScript disabled.
- [x] **10.4 · P2 · Restore missing guide routes.** Include Word, unredact PDF, unblur plate, JPEG XL and JFIF guides in the directory and search. Make Spanish WebP conversion discoverable via the language mapping. In `src/components/FooterEs.astro:12-19`, replace the blanket tracker claim with a source link and label English destinations. Verify every catalogue URL resolves.
- [x] **10.5 · P2 · Design · Bring the chooser forward.** Start with `src/styles/global.css:749-760,877-939` and `src/components/RedactWidget.astro:69-80`. Use a short benefit line, one trust disclosure, a prominent Choose file action, formats and limits. Remove the upload-arrow tile. Check whether the chooser and limits fit within the first 600 px on the four converter entry pages and both PDF pages.
- [x] **10.6 · P2 · Search review · Consolidate instructions.** Feed `src/components/HowToSteps.astro`, `FaqList.astro` and `src/lib/guide.ts` from one set of content per route. Keep PDF checks and Preview help accessible through anchors. Trim repeated Browse instructions on converters. Compare generated FAQ/HowTo answers with visible steps, including the actual Convert and Download presses.
- [x] **10.7 · P2 · Repair landmarks and control semantics.** In `src/layouts/Layout.astro:40-42`, add a skip link and ensure exactly one main per route, accounting for pages that already have one. Fix heading jumps in `src/components/HowToSteps.astro:16` and `Footer.astro:16`. Replace nested button roles with a single native chooser and named progress. Check keyboard order and accessible names across all widget families.
- [ ] **10.8 · P2 · Design · Unify visual tokens.** Consolidate `src/styles/global.css:12-113,362-425,815-939`. Keep system sans and mono, light green `#176b4a`, dark mint `#55c28b` and OS themes. Use 16 px controls, 14 px supporting text, 13 px lowercase format labels, a 4 px spacing scale and 7/11/15 px radii. Check contrast and wrapping on light and dark surfaces. Keep document rendering colours independent of UI tokens.
- [x] **10.9 · P2 · Quick · Respect reduced motion.** Stop rotation in `src/styles/global.css:1160-1164` under reduced motion. Verify an operation still has visible, announced text progress.
- [x] **10.10 · P2 · Strengthen focus and interactive boundaries.** Replace shadow-only focus at `src/styles/global.css:150-154,386-388` with a solid offset outline. Separate control edges from quiet decorative borders. Check light, dark and forced colours for keyboard visibility.
- [ ] **10.11 · P3 · Retire redundant CSS gradually.** Start with the duplicated panel and FAQ rules at `src/pages/jfif-to-jpg.astro:408-414`, local heading overrides and unused aliases in `src/styles/global.css:41-65`. Remove an alias only after checking all consumers. Compare screenshots at 480, 640, 760 and 960 px before collapsing breakpoints.

## Optional future decisions

These are outside the immediate redesign. They need separate approval.

- [x] **F1 · P3 · Decide whether to offer a local example.** If the static comparison leaves users unsure, try a synthetic statement through the existing `RedactWidget` intake. Verify that no document data is sent and no PDF library loads before someone requests the example.
- [x] **F2 · P3 · Review limits before any paid tier.** Use the shared converter settings to distinguish memory limits from any future product limits. Show applicable limits before selection. Keep verification, recovery and downloading an already-created file available.
- [x] **F3 · P3 · Review placement before any advertising.** Keep ads out of file-handling pages, editors, verification, results, privacy and sensitive guidance. If considering unrelated editorial pages, assess script isolation and update the disclosures in `src/pages/privacy-policy.astro` first.

## Verification for each approved implementation batch

1. Work on a new branch. Limit each commit to its approved batch and preserve unrelated and untracked files. Run `npx astro check`, `npm run build` and relevant Playwright tests before each commit. Never push or deploy.
2. Use synthetic files only. Check desktop at 1366 × 850 and touch at 390 × 844 in light and dark mode. Include 375 px for directory changes. Verify keyboard operation, visible focus and error recovery. Use physical Safari for touch and memory checks when available.
3. For redaction work, keep the existing text-removal and pixel assertions. Run the core suites below in Chromium and WebKit, plus any affected specialist pages such as tax, SAR or Outlook.

```sh
npx playwright test tests/redact-pdf.spec.ts tests/redact-pdf-find.spec.ts \
  tests/redact-bank-statement.spec.ts tests/redact-image.spec.ts \
  tests/check-pdf-redaction.spec.ts
```

4. For other changes select the matching suites in `tests/`, including `dropzone.spec.ts`, `not-found.spec.ts`, `sign-pdf.spec.ts`, `email-tools.spec.ts`, `gif-compressor.spec.ts`, `jfif-to-webp.spec.ts`, `webp-converters.spec.ts` and `tiff-converters.spec.ts`. Add coverage where the affected route has none.
5. Check that code, codecs and workers remain lazy where appropriate. Inspect synthetic-file requests for uploads or file details in URLs. Keep Cloudflare Web Analytics disclosed. Recheck page metadata and internal links when content changes. Use Astro, TypeScript and shared CSS with no new backend, web fonts or UI framework.
