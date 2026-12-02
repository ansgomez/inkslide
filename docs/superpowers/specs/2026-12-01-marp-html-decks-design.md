# Marp HTML decks in Inkslide (iPad) — design

Status: built (v1) · 2026-12-01 · branch `feat/marp-html-decks`. Where the build differs from the text below, the notes marked *As built* say so.

## Why

The author teaches from MarpX decks (Marp HTML exports with transitions, CSS animations and
embedded video) and wants to write on them with the Apple Pencil on an iPad. The deck's own
note-taker (Marp Notes, `lib/annotate` in the MarpX repo) works in a desktop browser, but on
the iPad an HTML file from the Files app opens in a preview without JavaScript, and serving it
needs a web server app that iPadOS suspends in the background. Inkslide already runs on the
iPad (Tauri 2, free Apple ID, kept signed by `apps/mobile/scripts/ios-refresh.mjs`) and its
annotation core is a descendant of Marp Notes with the same notes format. So Inkslide learns
to open Marp HTML decks, with its own ink layer on top.

This reverses `ff1367f` ("drop opening Marp HTML decks from the roadmap"): that assumed the
browser covers it, which does not hold on the iPad.

## Goals

- Open a single-file Marp HTML deck (`marp --html`, e.g. MarpX `make single`) from the iPad
  picker and show it live: Marp transitions (View Transitions, iPadOS 18+, which the
  author's iPad runs; on 17 slides change without animating), CSS animations, fragments.
- Write on it with Inkslide's own ink layer: same toolbar, tools, Pencil handling, palm
  rejection, gestures, undo, blank pages and autosave as a PDF.
- Notes in the existing `marp-notes` format, slide pages `s1…sN`, stored like PDF notes
  (app data, keyed by the file's SHA-256). Notes made with Marp Notes in a browser can be
  imported, and Inkslide's notes can be loaded by the deck's Marp Notes (version 1 files).
- Annotated PDF export: the user picks the deck's PDF version (`marp --pdf`) and the notes
  are drawn onto it with `@inkslide/export`.

## Non-goals (v1)

- Video. MarpX decks link videos from the web (`<source src="https://…">`) and `make single`
  inlines only images; the frame has no network. Author's decision: no video in v1. Videos
  come with folder import (the deck plus its files), the next step. The helper still sends
  `pause` on slide changes so a video added later behaves.
- Decks with separate asset files (images next to the HTML). Single file only.
- A deck library (decks kept in the app, listed on the start screen). The author wants one;
  it gets its own spec after this lands, for PDFs and decks alike. *(Builder's call to split:
  it is independent of showing a deck and the Tauri adapter has no recent files today.)*
- Marp decks in the browser/PWA and Electron builds. They keep opening PDFs only; the open
  dialog there does not offer `.html`.
- Presenter mode for decks (the Tauri builds have no presenter mode anyway).
- Snapshot tool on deck slides (the page cannot read pixels of the cross-origin frame). It is
  disabled on slide pages of a deck and works on its blank pages.
- Notes per fragment step. Notes belong to the slide.

## Anti-goals

- The deck's HTML must never reach Inkslide's file commands, the Tauri IPC, the network or
  the app's page. A deck is untrusted content, like a PDF.
- No regression for PDFs: the PDF path through `viewer.ts` keeps its behaviour and tests.
- No second ink engine: Marp Notes, if injected in the deck, stays hidden and inactive.

## Approaches considered

- **A. Inkslide draws, the deck only shows (chosen).** The deck runs in a sandboxed frame;
  Inkslide's SVG/canvas ink layer sits on top and drives slide changes. One ink engine, one
  toolbar and behaviour for PDFs and decks, notes in Inkslide's store. Costs: the viewer
  gets a second page source, slide changes go through messages, export needs the deck's PDF.
- **B. The deck's own Marp Notes draws.** Inkslide only frames the deck and stores what Marp
  Notes saves. Faster, but two ink engines with diverging features in one app, and no export
  (Marp Notes prints, and the mobile web views have no `window.print()`).
- **C. Rasterise the deck to images and treat it as a PDF.** Loses what the author wants
  (animations, video). Rejected.

The author chose A after the trade-offs above.

## Design

### 1. Serving the deck: a `deck:` scheme in the Tauri shell

A frame cannot be a `blob:` or `srcdoc` document: those inherit the app page's CSP
(`script-src 'self'`), which blocks Marp's inline scripts. The shell registers an
asynchronous URI scheme protocol `deck` (`deck://localhost/…` on iOS and macOS,
`http://deck.localhost/…` on Android) in `apps/mobile/src-tauri/src/lib.rs`:

- New command `open_deck(id)`: takes a pick id from `pick_file` with a new kind `Kind::Deck`
  (filter `("Marp deck", ["html", "htm"])`, limit 256 MB), reads the file once through the
  existing picked-file grant, keeps it in memory as the one current deck under a fresh random
  token, and returns `{ token, sha256, name }`. A new open replaces it; nothing is written.
- The scheme handler serves only `deck://localhost/<token>/index.html` with the current
  deck's bytes, the helper script (section 3) inserted before `</body>`, and headers:
  `Content-Type: text/html; charset=utf-8` and a CSP
  `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:;
  img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none';
  frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts`.
  Any other path, token or method is 404. Fonts or images from the web (e.g. Google Fonts in
  MarpX themes) do not load; the deck falls back to local fonts. *(Accepted: offline and no
  network from untrusted content.)*
- The frame element is `<iframe sandbox="allow-scripts">`, no
  `allow-same-origin`: its origin is opaque, so even a page CSP slip would not give it the
  app's origin or storage. The app page's CSP (both the Vite meta and
  `tauri.conf.json`) gains `frame-src deck: http://deck.localhost` in the Tauri build only.
- A Tauri capability must not list the `deck` origin: the frame gets no commands. What
  protects the IPC is the invoke key, which Tauri's init scripts inject into the main frame
  only; the frame cannot read it. The invoke key and `__TAURI_INTERNALS__` must never reach a
  frame (no all-frames init script, no forwarding to the deck). Tests check this (a Rust test
  on the capability files; a manual iPad check that a forged `invoke` posted to the web view's
  IPC handler from the frame is rejected), not only that `__TAURI_INTERNALS__` is absent.
- The frame's origin is opaque, so `localStorage` throws there. Marp Notes reads it
  unguarded at startup (`lib/annotate/main.js`), which only stops Marp Notes (wanted). Whether
  Marp's bespoke code survives must be checked against a real deck (fixture: a MarpX
  `examples/html/*.html` export).
- Size limit for a deck: 128 MB. The bytes sit in Rust memory and again, decoded, in the
  WebContent process; larger decks risk iOS killing the app. *(Builder's call.)*
- Targets: iPadOS, plus the macOS Tauri dev target for development. The page CSP lists both
  scheme forms (`deck:` and `http://deck.localhost`); Android, Windows and Linux are untested
  in v1. *(Builder's call.)*

### 2. Page source abstraction in the viewer

`viewer.ts` today assumes PDF.js pages. Introduce a small `PageSource` interface in
`apps/web/src/` with two implementations:

- `PdfSource`: today's code moved behind the interface (PDF.js, bitmap cache, overview
  thumbnails, snapshot area render).
- `DeckSource` (`deck.ts`): owns the iframe and the message channel. Page size = the deck's
  slide viewBox (usually 1280×720), page ids `s<n>`, the notes `deck` without `source`
  (a Marp deck, per NOTES-FORMAT.md).

The ink stack stays as it is; for a deck the `canvas.ink-pdf` is replaced by the iframe:

```
 .ink-page            fitted box with the slide's aspect ratio; pinch zoom transforms it
  ├ iframe.ink-deck   deck:// frame, exactly the box size, pointer-events: none (see 4)
  ├ svg.ann-page      annotation surface, viewBox = slide size
  └ canvas.ink-live   stroke being drawn
```

Marp scales the active slide to fit its viewport, and the frame has the slide's aspect ratio,
so slide pixels and the SVG viewBox line up. Blank pages are drawn by the viewer as today
(paper under the layer); the frame is hidden while a blank page is shown.

The overview shows deck tiles with the slide number and the slide's notes on white (no
thumbnails: one frame per tile is too heavy on an iPad). *(Builder's call; thumbnails could
come later from the deck's PDF.)*

### 3. The helper script inside the deck

Injected by the scheme handler, about 100 lines, no dependencies. It talks to the parent
only through `postMessage` with `'*'` as target (the parent's origin is not known to an
opaque frame) and checks that messages come from `window.parent`. The parent checks
`event.source === iframe.contentWindow` and parses every message with a strict
`parseDeckMessage` (like `parsePresenterMessage`): known types and fields only.

- On load it reports `ready { slides, size: [w, h], title, fragments: number[] }` from the
  Marp DOM (`svg[data-marpit-svg]`, its viewBox, `<title>`, fragment counts per slide).
- It turns off what would compete with Inkslide: hides Marp's on-screen controls and, if the
  deck has Marp Notes injected, its toolbar and layers (`.ann-*`), and stops Marp Notes'
  keyboard handlers.
- Commands from the parent: `go { slide, fragment }` (jump; `fragment: 'last'` for going
  back), `step { dir: 1 | -1 }` (next/previous fragment or slide, as the arrow keys do), and
  `pause` (all videos, sent on leaving a slide). No `play`: WebKit on iOS does not count a
  parent's message as a user gesture, and the `allow="autoplay"` attribute is ignored, so a
  video with sound starts only from a tap in Interact mode. Implementation: Marp's hash navigation for
  jumps and the bespoke keyboard handling for steps. *(How bespoke is driven is the builder's
  call; it must be verified against a MarpX deck, including transitions.)*
- It reports `at { slide, fragment }` after every change, so the parent's page counter and
  ink page follow, also for changes made in the deck itself.

### 4. Navigation and input

- Inkslide's page order for a deck: slide n (with its fragments), its blank pages, slide n+1.
  `→`, swipe and the next button send `step 1` while the slide has fragments left, then move
  to the blank pages or the next slide; `←` mirrors it. The counter shows `3 / 44`, with
  `· 2/4` for fragments when the slide has them.
- Ink stays on the slide while its fragments change.
- The frame never receives pointer input while writing. A new toolbar tool **Interact**
  (hand icon, key `I`, shown only for decks) makes the ink layer transparent to input, so
  taps reach the deck: video controls, links (links are blocked by the sandbox anyway).
  Switching to any ink tool takes input back. Touches over a cross-origin frame never reach
  the app page, so in Interact mode pinch, pan and swipe over the slide do nothing; the
  toolbar's ‹ › buttons and keys still turn pages, and the pen (a stroke on the ink layer is
  impossible then) does not switch back by itself. *(Builder's call: explicit switch back,
  shown by the active tool.)*

### 5. Notes, open and autosave

- `PlatformAdapter` gets `openDeck?(): Promise<DeckFile | null>` (Tauri only) returning
  `{ name, sha256, url }`. The viewer's open path branches by file kind; the start screen and
  the ⋯ menu offer "Open PDF" and "Open Marp deck" on Tauri.
- Notes: `readNotes` / `writeNotes` with the deck's SHA-256, same `notes/<sha256>.notes.json`
  store and autosave as PDFs. New notes for a deck are written as version 1 unless they hold
  images (existing rule), so Marp Notes can load them.
- Import accepts Marp Notes files for a deck without scaling (same size), and v3 PDF notes of
  the same page count with a scale warning (the existing `scaleV1ToPdf`, inverted).

### 6. Export

Export on a deck asks for its PDF (picker, `Kind::Pdf`), checks the page count against the
slide count (refuses with a plain message if different), and calls `@inkslide/export` with
the deck's notes treated as Marp notes on that PDF (the existing Marp → PDF scaling, usually
0.75). The result goes through the share sheet as today.

*As built:* the command is `set_deck` (takes the bytes read by `read_picked`, returns the token),
not `open_deck`; the token is checked in the page against `/^[0-9a-f]{32}$/` and the page
refuses a deck over 128 MB. The deck's CSP ends in `sandbox allow-scripts`, so the document stays
opaque wherever it is loaded. Tauri treats registered schemes as local origins and wry exposes
the IPC handler to every frame on iOS and macOS, so the claim above that Tauri's origin check
refuses the frame does not hold: the frame can post to the handler, and the invoke key, injected
into the main frame only, is what keeps it off the IPC (on every platform; Android is untested
in v1). The sandbox and both CSPs keep the deck off the network, the app's origin and storage. On
WebKit, taps on deck buttons inside Marp's scaled `foreignObject` may not register in Interact
mode (to verify on the iPad). Importing PDF (version 3) notes onto a deck is not supported
(ROADMAP). Export asks `adapter.openPdf()` for the PDF, refuses a different page count
("The PDF has N pages, the deck M slides. Export the deck as PDF again (marp --pdf) and pick
that.") and names the result `<deck name>-notes.pdf`; print uses the same path. Next: folder
import with videos, deck library.

## Testing

- Rust: `Kind::Deck` filter and limit; `open_deck` grants and replacement; the scheme
  handler serves only the current token, injects the helper once, sends the CSP; capability
  files never mention `deck`.
- Unit (Vitest): `parseDeckMessage`; `DeckSource` page ids, order with fragments and blank
  pages; the export page-count check; helper script logic against a fixture Marp DOM
  (happy-dom).
- e2e (Playwright, web build with a stand-in adapter serving a fixture deck from the dev
  server with the same CSP and sandbox): open, write, step through fragments, blank page,
  autosave, Interact tool.
- Manual on the iPad: a real MarpX deck with transitions and fragments; Pencil
  latency over the frame; frame has no `__TAURI_INTERNALS__`.

## Docs to update

`docs/ARCHITECTURE.md` (deck scheme, page sources, frame), `apps/mobile/README.md` (commands,
scheme, CSP), `docs/USER-GUIDE.md` (opening decks, Interact, export), `docs/ROADMAP.md` (decks
on the iPad; library and folder import next).

## Left to the builder

How bespoke is driven from the helper; the exact `PageSource` split inside `viewer.ts`; the
Interact icon; the overview tile look; message names.
