# Marp HTML decks (iPad) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Inkslide on the iPad opens a single-file Marp HTML deck, shows it live in a sandboxed frame, and lets the user write on it with Inkslide's own ink layer, notes stored and exported like a PDF's.

**Architecture:** The Tauri shell serves the current deck on a `deck:` URI scheme with a strict CSP; the web front end shows it in `<iframe sandbox="allow-scripts">` under the existing SVG/canvas ink stack. A helper script injected into the deck talks to the viewer over `postMessage` (slide count, size, fragments, current slide; go/step/pause). The viewer's session gets either a PDF or a deck as its background; notes, autosave, blank pages and tools are unchanged.

**Tech Stack:** TypeScript (Vite, Vitest, happy-dom, Playwright), Rust (Tauri 2.12), Marp CLI (fixture only).

**Spec:** `docs/superpowers/specs/2026-12-01-marp-html-decks-design.md`

## Global Constraints

- Frame: `<iframe sandbox="allow-scripts">`, never `allow-same-origin`, no `allow` attribute.
- Deck response CSP, exactly: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts`.
- Deck URL: `deck://localhost/<token>/index.html` (iOS, macOS, Linux), `http://deck.localhost/<token>/index.html` (Android, Windows). Page CSP (Tauri build only) adds `frame-src deck: http://deck.localhost`.
- Deck size limit 128 MB (`MAX_DECK_BYTES = 128 << 20`); picker filter `("Marp deck", ["html", "htm"])`.
- No capability file may mention `deck`; the frame gets no commands.
- Marp page ids are `s<n>` (`NotesDoc` deck without `source`); deck notes stay version 1 unless they hold images.
- Targets: iPadOS and the macOS Tauri dev target. Web/PWA and Electron do not offer decks.
- No video in v1; no `play` message. No snapshot on deck slide pages. Presenter mode untouched.
- PDF behaviour and all existing tests unchanged (`pnpm test`, `pnpm typecheck`, e2e, `cargo test`).

## Review Focus

1. An `.html` that is not a Marp deck (no `svg[data-marpit-svg]`) → banner, nothing opened, the open document stays. (Task 7 e2e `rejects a non-Marp html`.)
2. A deck whose scripts never answer (helper blocked, deck crashes at load) → banner after `DECK_READY_MS` (10 s), nothing opened. (Task 6 test `times out without ready`.)
3. Messages from the deck that are malformed, oversized or from another window → ignored, never thrown. (Task 2 tests on `parseDeckMessage`; Task 6 test `ignores other sources`.)
4. Reopening the same deck file (same SHA-256), also after renaming → its notes come back. (Task 7 e2e `notes survive reopen`.)
5. Saved notes with more slides than the deck (deck edited since) → the existing load warnings, no crash. (Task 7 e2e `fewer slides than notes`.)

---

### Task 1: Fixture deck and sandbox probe

Proves that a real Marp bespoke deck runs in an opaque sandboxed frame under the deck CSP (the spec's open question on `localStorage` and bespoke) before anything depends on it.

**Files:**
- Create: `apps/web/e2e/fixtures/deck.md`, `apps/web/e2e/fixtures/deck.html` (generated, committed), `apps/web/e2e/fixtures/deck.pdf` (generated, committed), `apps/web/e2e/fixtures/not-marp.html`
- Create: `apps/web/e2e/deck-fixture.ts`, `apps/web/e2e/deck-probe.spec.ts`

**Interfaces:**
- Produces in `deck-fixture.ts`: `DECK_CSP: string` (the Global Constraints value) and `serveDeck(page: Page, html: string, path = '/__deck/t1/index.html'): Promise<string>`: routes that same-origin path, answers with `html` and headers `Content-Type: text/html; charset=utf-8`, `Content-Security-Policy: DECK_CSP`; returns the URL.

- [ ] **Step 1: Write `deck.md`**: 4 slides, `marp: true`, `transition: fade`; slide 2 has a 3-item fragmented list (`* a` bullets); slide 4 has `<button id="tap" onclick="document.title='tapped'">Tap</button>`; each slide's heading is `Slide N`.
- [ ] **Step 2: Generate**: `marp --html apps/web/e2e/fixtures/deck.md -o apps/web/e2e/fixtures/deck.html` and `marp --pdf apps/web/e2e/fixtures/deck.md -o apps/web/e2e/fixtures/deck.pdf`. Expected: `grep -c data-marpit-svg deck.html` ≥ 4; the PDF has 4 pages.
- [ ] **Step 3: Write `not-marp.html`**: plain HTML, one `<h1>`, no scripts.
- [ ] **Step 4: Write test `bespoke runs in an opaque sandboxed frame`**: `page.goto('./')`, collect `pageerror`; `serveDeck(page, deckHtml)`; insert `<iframe sandbox="allow-scripts" style="width:640px;height:360px">` with that src; in the frame assert `svg[data-marpit-svg].bespoke-marp-active` count 1; after `location.hash = '#3'` in the frame the active svg is the third (bespoke keeps working despite `localStorage` throwing in an opaque origin).
- [ ] **Step 5: Run** `pnpm --filter @inkslide/web exec playwright test deck-probe` and `INKSLIDE_E2E_WEBKIT=1 pnpm --filter @inkslide/web exec playwright test deck-probe --project webkit`. Expected: PASS on both. If bespoke fails in the opaque origin, STOP and report: the sandbox model needs the author's decision.
- [ ] **Step 6: Commit** `test(web): Marp deck fixture and sandbox probe` (include the spec and this plan in the first commit).

### Task 2: Deck message protocol

**Files:**
- Create: `apps/web/src/deck/messages.ts`
- Test: `apps/web/test/deck-messages.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const DECK_TAG = 'inkslide-deck';
  export const MAX_DECK_SLIDES = 2000;
  export type DeckToHost =
    | { tag: typeof DECK_TAG; type: 'ready'; slides: number; size: [number, number]; title: string; fragments: number[] }
    | { tag: typeof DECK_TAG; type: 'at'; slide: number; fragment: number };
  export type HostToDeck =
    | { tag: typeof DECK_TAG; type: 'go'; slide: number; fragment: number | 'last' }
    | { tag: typeof DECK_TAG; type: 'step'; dir: 1 | -1 }
    | { tag: typeof DECK_TAG; type: 'pause' };
  export function parseDeckMessage(data: unknown): DeckToHost | null;
  ```
  `slide` 1-based; `fragment` 0 = none shown yet; `fragments[i]` = fragment count of slide i+1.

- [ ] **Step 1: Write failing tests**: `accepts ready` (4 slides, `[1280,720]`, `fragments: [0,3,0,0]`) → equal object of known fields only (extra `x` dropped); `rejects`: non-object, wrong `tag`, unknown `type`, `slides` 0 / non-integer / > 2000, `size` not two finite positives ≤ 10000, `fragments.length !== slides`, negative or non-integer fragment count, `at` with `slide` < 1 or `fragment` < 0; `title` over 500 chars is truncated to 500; `never throws` on a throwing getter → null.
- [ ] **Step 2: Run** `pnpm --filter @inkslide/web exec vitest run test/deck-messages.test.ts` → FAIL.
- [ ] **Step 3: Implement** with field reads in try/catch, rebuilding from checked fields (as `parsePresenterMessage` in `packages/annotate/src/presenter.ts`).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(web): deck message protocol`.

### Task 3: Helper script inside the deck

**Files:**
- Create: `apps/web/src/deck/helper.js` (plain ES2020 IIFE, no imports; injected verbatim as an inline `<script>`)
- Test: `apps/web/test/deck-helper.test.ts` (happy-dom: body markup of `e2e/fixtures/deck.html`, then evaluate `helper.js`)

**Interfaces:**
- Consumes: Task 2 message shapes (written literally in the JS; tests check them with `parseDeckMessage`).
- Produces: `apps/web/src/deck/helper.js`, read by Task 4 (`include_str!`) and by the e2e stand-in (Task 7).

Behaviour:
- When the DOM is ready: post `ready` to `window.parent` (target `'*'`) from the count of `svg[data-marpit-svg]`, the first one's viewBox, `document.title`, and per slide the count of `[data-bespoke-marp-fragment]`. No slides → post nothing.
- Inject a `<style>` hiding `.bespoke-marp-osc` and Marp Notes UI (`[class^="ann-"], [class*=" ann-"]`).
- On `message` whose `source === window.parent` only: `go` → `location.hash = '#' + slide`, then step to the fragment (`'last'` = all of that slide); `step` → dispatch `keydown` `ArrowRight` / `ArrowLeft` on `document`; `pause` → `pause()` every `video, audio`.
- A `MutationObserver` on class and `data-bespoke-marp-fragment` attributes posts `at { slide, fragment }` when the pair changed.

- [ ] **Step 1: Write failing tests**: `posts ready` (4 slides, fixture viewBox, `[0,3,0,0]`, passes `parseDeckMessage`); `posts nothing for a non-Marp page`; `ignores messages from other sources` (`source: null` → hash unchanged); `go sets the hash`; `pause pauses media` (stub `<video>` with spy); `hides controls` (an inserted style contains `.bespoke-marp-osc`).
- [ ] **Step 2: Run** `pnpm --filter @inkslide/web exec vitest run test/deck-helper.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Whether arrow-key dispatch drives bespoke reliably is checked in Task 7's e2e on the real fixture (Chromium and WebKit); if not, use bespoke's hash form `#<slide>.<fragment>`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(web): helper script for Marp decks`.

### Task 4: Tauri shell — deck kind, `set_deck`, `deck:` scheme, CSPs

**Files:**
- Modify: `apps/mobile/src-tauri/src/lib.rs` (`Kind`, state `CurrentDeck`, command `set_deck`, scheme handler, `generate_handler!` ~l.486)
- Modify: `apps/mobile/src-tauri/build.rs` (`COMMANDS` += `"set_deck"`)
- Modify: `apps/mobile/src-tauri/capabilities/default.json` (`"allow-set-deck"`)
- Modify: `apps/mobile/src-tauri/tauri.conf.json` (`csp` gains `"frame-src": "deck: http://deck.localhost"`)
- Modify: `apps/web/vite.config.ts` (`pageCsp(true)` appends `frame-src deck: http://deck.localhost`)
- Modify: `apps/mobile/src-tauri/Cargo.toml` (`getrandom`, the version already in `Cargo.lock`)
- Test: Rust tests in `lib.rs`; `apps/mobile/test/config.test.mjs`

**Interfaces:**
- Consumes: `include_str!("../../../web/src/deck/helper.js")`.
- Produces: `pick_file { kind: "deck" }` + `read_picked` (existing commands, new kind); `set_deck` (name + bytes, sent like `write_share_file`) → token (32 hex chars, fresh per call, replaces the previous deck); scheme `deck` serving `GET /<token>/index.html`.

- [ ] **Step 1: Write failing Rust tests**: `kind_deck_filter_and_limit` (`Kind::parse("deck")`, filter `("Marp deck", ["html","htm"])`, `max_bytes() == 128 << 20`); `set_deck_rejects_oversize`; `deck_response_serves_only_current_token` (current token + `index.html` → 200, body has the deck text and the helper exactly once, before the last `</body>` or appended; old token, other path, `..`, non-GET, no deck → 404); `deck_response_headers` (Content-Type, exact CSP); `capabilities_never_mention_deck` (no `deck` in any `capabilities/*.json`).
- [ ] **Step 2: Write failing config tests**: Tauri page CSP and `tauri.conf.json` both carry `frame-src deck: http://deck.localhost`; `pageCsp(false)` has no `frame-src`.
- [ ] **Step 3: Run** `cargo test --manifest-path apps/mobile/src-tauri/Cargo.toml` and `pnpm --filter @inkslide/mobile test` → FAIL.
- [ ] **Step 4: Implement.** Response building as a pure `fn deck_response(current: Option<&Deck>, method: &str, path: &str) -> DeckResponse { status: u16, headers: Vec<(&'static str, String)>, body: Vec<u8> }`, wrapped by `register_asynchronous_uri_scheme_protocol("deck", …)`. Token from `getrandom` (16 bytes, hex). `set_deck` parses its body like `write_share_file` (raw on iOS/desktop, base64 on Android).
- [ ] **Step 5: Run** both → PASS; `cargo check` clean.
- [ ] **Step 6: Commit** `feat(mobile): serve Marp decks on a sandboxed deck: scheme`.

### Task 5: Adapter `openDeck` (Tauri)

**Files:**
- Modify: `packages/annotate/src/io.ts`, `apps/web/src/platform/tauri.ts`
- Test: `apps/web/test/tauri-adapter.test.ts`

**Interfaces:**
- Produces in `io.ts`:
  ```ts
  /** An opened Marp HTML deck: a PdfFile with empty bytes (notes are keyed by sha256), and the frame URL. */
  export interface DeckFile extends PdfFile { kind: 'deck'; url: string; sha256: string }
  export const isDeckFile = (f: PdfFile): f is DeckFile => (f as DeckFile).kind === 'deck';
  // PlatformAdapter:
  /** Pick a Marp HTML deck and make it loadable in the deck frame. null if cancelled. */
  openDeck?(): Promise<DeckFile | null>;
  ```
- Tauri `openDeck`: `pick('deck')` → `readPicked(id)` → `sha256Hex(bytes)` → `invoke('set_deck', ...fileArgs(os, bytes, name))` → URL `http://deck.localhost/<token>/index.html` on Android or a Windows UA, else `deck://localhost/<token>/index.html`; `name` via `nameFromPath`; `bytes: new Uint8Array()`.

- [ ] **Step 1: Write failing tests** (existing invoke mock): `openDeck returns null when cancelled`; `openDeck sends the bytes and builds the iOS URL`; `… the Android URL`; `sha256` equals `sha256Hex` of the bytes; returned `bytes` is empty.
- [ ] **Step 2: Run** `pnpm --filter @inkslide/web exec vitest run test/tauri-adapter.test.ts` → FAIL.
- [ ] **Step 3: Implement**; widen `pick(kind)` to `'pdf' | 'notes' | 'deck'`.
- [ ] **Step 4: Run** → PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(web): open Marp decks through the Tauri adapter`.

### Task 6: `DeckSource` — frame, handshake, fragment turns

**Files:**
- Create: `apps/web/src/deck/source.ts`
- Test: `apps/web/test/deck-source.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces:
  ```ts
  export const DECK_READY_MS = 10_000;
  export interface DeckInfo { slides: number; size: [number, number]; title: string; fragments: number[] }
  export interface DeckAt { slide: number; fragment: number }
  export interface DeckSource {
    readonly frame: HTMLIFrameElement;   // class "ink-deck", sandbox="allow-scripts"
    readonly info: DeckInfo;
    readonly at: DeckAt;
    go(slide: number, fragment: number | 'last'): void;
    step(dir: 1 | -1): void;
    pause(): void;
    onAt(fn: (at: DeckAt) => void): () => void;
    destroy(): void;                     // removes the listener and the frame
  }
  /** Mount a frame for `url` in `parent`; resolve on `ready` from that frame; reject after readyMs ("The deck did not start …"), frame removed. */
  export function openDeckSource(parent: HTMLElement, url: string, readyMs?: number): Promise<DeckSource>;
  /** Pure: dir 1 → 'fragment' iff at < fragments; dir −1 → 'fragment' iff at > 0; else 'page'. */
  export function deckTurn(fragments: number, at: number, dir: 1 | -1): 'fragment' | 'page';
  ```

- [ ] **Step 1: Write failing tests**: `deckTurn` table (fragments 3: at 0,1,2 → fragment and 3 → page for +1; at 0 → page and 1 → fragment for −1; fragments 0 → page both ways); `resolves on ready from its frame` (`MessageEvent` with `source: frame.contentWindow`); `ignores other sources` (still pending); `times out without ready` (fake timers, readyMs 50, message contains "did not start", frame gone); `onAt fires on at`; `go posts a go message` (spy on `contentWindow.postMessage`, target `'*'`); `destroy removes the frame`.
- [ ] **Step 2: Run** `pnpm --filter @inkslide/web exec vitest run test/deck-source.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(web): deck source (frame, handshake, fragment turns)`.

### Task 7: Viewer — open a deck, slides, notes, fragments

**Files:**
- Modify: `apps/web/src/viewer.ts`, `apps/web/src/counter.ts`, `apps/web/src/overview.ts`, `apps/web/src/main.ts`, `apps/web/src/style.css`
- Test: `apps/web/test/counter.test.ts`; Create `apps/web/e2e/deck.spec.ts`

**Interfaces:**
- Consumes: Tasks 1, 5, 6.
- Produces:
  - `counter.ts`: `slideNumber(pageId: string): number | null` (`p<n>` or `s<n>`; replaces `pdfPageNumber` in the viewer); `slideIdOf(doc: NotesDoc, n: number): string` (`slidePrefix(doc.deck.source)` + n); `pageCounter(doc, pageId, fragment?: { at: number; of: number })` appends `` ` · ${at}/${of}` `` when `of > 0`.
  - `Session`: `pdf: PdfDoc | null`, `deck: DeckSource | null` (exactly one set).
  - `Viewer.openDeck(): Promise<void>`; `open(file)` branches on `isDeckFile`.
  - File group item `{ id: 'open-deck', label: 'Open Marp deck…', menu: true, hidden: () => !adapter.openDeck }`; start-screen button `.ink-open-deck` with the same condition (`main.ts`).
  - `overview.ts`: `pdf` optional; without it, tiles show the slide number and notes on white.

Changes in `viewer.ts` (the PDF path must behave exactly as before):
- `load()`: move its PDF-specific head into `prepare(file) → { title, newDoc, pages, pdf: PdfDoc | null, deck: DeckSource | null }`; a deck uses `openDeckSource(pageEl, file.url, readyMs)` and `newDoc = () => new NotesDoc({ title, slides, size })` (no `source`). Everything after (saved notes, retry, backup, keep unreadable, close, reread) is shared. A failure → banner `Could not open ${name}: …`, frame removed, open session untouched. `readyMs` is `DECK_READY_MS`, or `window.__inkslideDeckReadyMs` when that test hook is set.
- `startSession`: first page `slideIdOf(doc, 1)`; every literal `` `p${…}` `` / `'p1'` in the viewer goes through `slideIdOf`; `bitmaps.setDoc` only with a pdf.
- `show(pageId)`: the frame is hidden on blank pages; on a slide change send `deck.pause()` then `deck.go(n, f)` with `f = 'last'` when arriving by stepping back, else 0.
- `pagesController().step(dir)`: on a deck slide page, `deckTurn(info.fragments[n-1], deck.at.fragment, dir) === 'fragment'` → `deck.step(dir)` and `app.refresh()`; else the existing neighbour logic. `label()` passes the fragment state to `pageCounter`.
- `deck.onAt`: a slide changed by the deck itself (Interact taps) → `show(slideIdOf(doc, at.slide))`; always `app.refresh()`.
- `paint()`, `prefetch()`: return without a pdf. `snapshotArea`: null on a deck slide page.
- `closeSession`: `deck?.destroy()`.
- CSS: `.ink-page > iframe.ink-deck { position:absolute; inset:0; width:100%; height:100%; border:0; pointer-events:none; background:#fff }`, `.ink-page.is-blank > iframe.ink-deck { visibility:hidden }`.

e2e stand-in: `page.addInitScript` installs a minimal `window.inkslide` bridge as `backup.spec.ts` does (in-memory notes keyed by sha256), plus `openDeck()` returning `{ kind:'deck', path:null, name:'deck.html', bytes:new Uint8Array(), sha256:'a'.repeat(64), url:'/__deck/t1/index.html' }`; `serveDeck` serves `deck.html` with `helper.js` inserted before `</body>`.

- [ ] **Step 1: Write failing unit tests** in `counter.test.ts`: `slideNumber('s3') === 3`, `slideNumber('p3') === 3`, `slideNumber('b-x') === null`; `slideIdOf` for a Marp and a PDF doc; `pageCounter` with `{ at: 2, of: 3 }` ends with `· 2/3`, with `of: 0` unchanged.
- [ ] **Step 2: Write failing e2e tests** in `deck.spec.ts`: `opens a deck` (counter `1 / 4`, `iframe.ink-deck[sandbox="allow-scripts"]`, svg surface present); `writes on a slide and saves` (pen stroke via `firePointers`; bridge notes JSON: page `s1` has 1 stroke, `format` `marp-notes`, no `source`); `steps through fragments` (to slide 2: `2 / 4 · 0/3`; → ×3: `· 3/3`; → `3 / 4`; ← `2 / 4 · 3/3`; the frame's active svg follows); `blank page hides the frame`; `notes survive reopen`; `fewer slides than notes` (seed notes with an `s6` page → warning banner, deck opens); `rejects a non-Marp html` (`not-marp.html`, `__inkslideDeckReadyMs = 300` → banner contains "did not start", previous document still open); `PDF still opens` (the existing `openPdf` helper after a deck); `imports Marp Notes json` (bridge `importNotes` returns a v1 Marp Notes file with a stroke on `s2` → stroke shown on slide 2, no scaling banner); `overview shows slide tiles` (open the overview: 4 tiles, numbered, tile 1 shows the stroke). Importing PDF (v3) notes onto a deck (inverse scaling) is not in v1: the import refuses with the existing size-mismatch path; note it in ROADMAP.
- [ ] **Step 3: Run** `pnpm --filter @inkslide/web exec vitest run test/counter.test.ts` and `pnpm --filter @inkslide/web build && pnpm --filter @inkslide/web exec playwright test deck` → FAIL.
- [ ] **Step 4: Implement** the changes above.
- [ ] **Step 5: Run** unit tests, all Playwright specs (PDF regressions included), and `INKSLIDE_E2E_WEBKIT=1 pnpm --filter @inkslide/web exec playwright test deck --project webkit` → PASS (adjust helper stepping per Task 3 Step 3 if WebKit fails).
- [ ] **Step 6: Commit** `feat(web): open Marp decks in the viewer`.

### Task 8: Interact tool

**Files:**
- Modify: `packages/annotate/src/toolbar.ts` (icon `hand`), `apps/web/src/viewer.ts`, `apps/web/src/style.css`
- Test: `apps/web/e2e/deck.spec.ts`

**Interfaces:**
- Consumes: Session `deck` (Task 7).
- Produces: viewer flag `interact`; toolbar item `{ id: 'interact', icon: 'hand', title: 'Interact (I): taps go to the deck; pick a pen to write again', active: () => interact, hidden: () => !s?.deck }` next to the core tools; key `I` (no modifiers) toggles it on a deck. On: `.ink-page.is-interact` → `svg.ann-page` and `canvas.ink-live` `pointer-events:none`, frame `pointer-events:auto`. Choosing any ink tool turns it off (use `createAnnotator`'s tool-change hook; if there is none, add `onToolChange?: (tool) => void` to the annotator in `packages/annotate/src/app.ts`, called where the tool is set). Off on blank pages and when the session closes.

- [ ] **Step 1: Write failing e2e tests**: `interact passes taps to the deck` (go to slide 4, press `I`, click `#tap` inside the frame → the frame's `document.title` is `tapped`); `pen tool ends interact` (`I`, then `P`: `interact` not active, a pen stroke adds a stroke); `hidden for PDFs` (PDF fixture open → no visible `[data-id="interact"]`).
- [ ] **Step 2: Run** `pnpm --filter @inkslide/web exec playwright test deck` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(web): Interact tool for Marp decks`.

### Task 9: Export onto the deck's PDF, docs

**Files:**
- Modify: `apps/web/src/viewer.ts` (`annotatedPdf`), `apps/web/e2e/deck.spec.ts`
- Modify: `docs/ARCHITECTURE.md`, `apps/mobile/README.md`, `docs/USER-GUIDE.md`, `docs/ROADMAP.md`, `docs/NOTES-FORMAT.md`

**Interfaces:**
- Consumes: `adapter.openPdf()`, `openPdfDoc`, `buildAnnotatedPdf(bytes, notesJson)`.
- Produces: for a deck session, `annotatedPdf(ses)` shows `banner('Pick the PDF version of this deck (marp --pdf) to export onto.')`, calls `adapter.openPdf()` (null → cancelled quietly), counts pages with `openPdfDoc`, refuses with `` `The PDF has ${n} pages, the deck ${slides} slides. Export the deck as PDF again (marp --pdf) and pick that.` `` when they differ, else `buildAnnotatedPdf(pdf.bytes, ses.doc.toJSON())` (Marp → PDF scaling in `io.loadNotes` applies), named `<deck name without .html>-notes.pdf`. Print on a deck uses the same path.

- [ ] **Step 1: Write failing e2e tests**: `exports onto the deck PDF` (bridge `openPdf` returns `deck.pdf`; one stroke on `s1`; bridge `exportPdf` gets bytes; parsed with pdf.js as the existing export tests do: 4 pages, page 1 has more operators than the original page 1); `refuses a PDF with another page count` (bridge returns the repo's `FIXTURE` PDF → banner contains "the deck 4 slides").
- [ ] **Step 2: Run** `pnpm --filter @inkslide/web exec playwright test deck` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS. Full gate: `pnpm typecheck && pnpm test && pnpm --filter @inkslide/web exec playwright test && cargo test --manifest-path apps/mobile/src-tauri/Cargo.toml` → all PASS.
- [ ] **Step 5: Update docs**: ARCHITECTURE (deck scheme, frame, helper, PDF-or-deck session); mobile README (`set_deck`, `Kind::Deck`, scheme, CSPs); USER-GUIDE (opening a deck, fragments, Interact, export); ROADMAP (decks on the iPad done; next: folder import with videos, deck library); NOTES-FORMAT (one line: Inkslide deck notes use `s<n>` like Marp Notes).
- [ ] **Step 6: Commit** `feat(web): export Marp deck notes onto the deck's PDF; docs`.

### Task 10: Manual check on the iPad (with the author)

- [ ] Build and install: iPad connected, `node apps/mobile/scripts/ios-refresh.mjs run --force`.
- [ ] A real MarpX `make single` deck: transitions animate, fragments step, Pencil latency over the frame feels like a PDF, Interact taps work, notes survive an app restart, export via the share sheet.
- [ ] Safari Web Inspector on the frame's context: `typeof window.__TAURI_INTERNALS__ === 'undefined'`; `fetch('ipc://localhost/read_notes')` is refused by CSP.
- [ ] From the same frame context, `window.webkit.messageHandlers.ipc.postMessage(...)` with a forged invoke body (no valid invoke key) is rejected: no command runs.
