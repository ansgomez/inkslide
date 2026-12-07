/* Inkslide web - entry point: page shell, platform adapter, open requests */
import '@inkslide/annotate/toolbar.css';
import './style.css';
import { isTyping } from '@inkslide/annotate/toolbar';
import { banner } from './banner';
import { getAdapter, isWebAdapter } from './platform';
import { createPresenter, type Presenter } from './presenter';
import { createWebPresenter, type PresenterSwitch } from './presenter-web';
import { setupPwa } from './pwa';
import { desktopRecentSource, mountRecentList } from './recent-list';
import { createViewer } from './viewer';

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector<T>(sel)!;

const adapter = getAdapter();
// Presenter mode: the audience window mirrors this one (presenter.ts, audience.ts). The
// desktop app opens it from its menu and relays through its bridge; the browser build
// opens a pop-up and talks to it over a BroadcastChannel (presenter-web.ts). Tauri
// (phones, tablets) has no presenter mode.
const bridge = window.inkslide;
let presenter: Presenter | null = null;
let presenterMode: PresenterSwitch | null = null;
if (bridge && typeof bridge.onPresenter === 'function') {
  presenter = createPresenter(m => bridge.presenterSend(m));
  bridge.onPresenter(on => presenter!.setActive(on));
} else if (!bridge && adapter.platform === 'web') {
  const web = createWebPresenter(() => viewer.session?.app.refresh(), text => banner(text, 'warn'));
  if (web) ({ presenter, mode: presenterMode } = web);
}
const viewer = createViewer({
  stage: $('.ink-stage'),
  page: $('.ink-page'),
  pdfCanvas: $('canvas.ink-pdf'),
  liveCanvas: $('canvas.ink-live'),
  empty: $('.ink-empty'),
}, adapter, presenter, presenterMode);

// F5 starts and ends presenter mode in the browser, as in the desktop app (where the
// menu has it). Only with a PDF open, or the audience window open: else F5 reloads
// (Ctrl/Cmd+R always does). In a text field it does nothing then (a reload would
// lose what is typed there).
if (presenterMode) {
  const mode = presenterMode;
  window.addEventListener('keydown', e => {
    if (e.key !== 'F5' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing) return;
    if (!viewer.session && !mode.on) return;
    e.preventDefault();
    if (!e.repeat && !isTyping(e.target)) mode.toggle();
  });
}

document.body.dataset.platform = adapter.platform;
$('.ink-open').addEventListener('click', () => void viewer.openFrom());
// Marp HTML decks: only where the adapter can open them (Tauri).
const openDeckButton = $('.ink-open-deck');
openDeckButton.hidden = !adapter.openDeck;
openDeckButton.addEventListener('click', () => void viewer.openDeck());

// Drag and drop: a PDF opens, a .json imports notes into the open PDF.
const hasFiles = (e: DragEvent): boolean => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragover', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer!.dropEffect = 'copy';
  document.body.classList.add('ink-dropping');
});
window.addEventListener('dragleave', e => {
  if (!e.relatedTarget) document.body.classList.remove('ink-dropping');
});
window.addEventListener('drop', e => {
  document.body.classList.remove('ink-dropping');
  if (!hasFiles(e)) return;
  e.preventDefault();
  const files = [...e.dataTransfer!.files];
  const pdf = files.find(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  const json = files.find(f => /\.json$/i.test(f.name));
  if (pdf) void viewer.openFile(pdf);
  else if (json && viewer.session) void json.text().then(text => viewer.importNotes({ name: json.name, text }));
  else banner('Drop a PDF to open it, or a notes .json file to import it.', 'warn');
});

// Browser build: service worker, recent files, launchQueue (pwa.ts).
const web = isWebAdapter(adapter) ? adapter : null;
if (web) setupPwa(viewer, web, $('.ink-empty'));

// Files the OS asks the app to open while it runs.
if (adapter.onOpenRequest) adapter.onOpenRequest(path => void viewer.openFrom(path));

// Native menu commands (Electron) that need the front end.
if (window.inkslide) {
  window.inkslide.onMenuCommand(command => {
    if (command === 'export') void viewer.exportPdf();
    else if (command === 'import-notes') void viewer.importNotes();
    else if (command === 'print') void viewer.print();
    else if (command === 'revert-backup') void viewer.revertToBackup();
    else if (command === 'close-file') void viewer.close();
  });
}

// Startup: the file from the command line (Electron), or ?pdf=<url> (web).
void (async () => {
  try {
    const initial = adapter.initialPath ? await adapter.initialPath() : null;
    const url = new URLSearchParams(location.search).get('pdf');
    if (initial) await viewer.openFrom(initial);
    else if (url && adapter.platform === 'web') await viewer.openFrom(url);
  } catch (e) {
    banner(`Could not open the file: ${(e as Error).message || e}`, 'error');
  }
  // Desktop: the recent files on the start screen (read when it is shown: at once,
  // or after Close file if a PDF was opened at start).
  if (window.inkslide) {
    void mountRecentList($('.ink-empty'), { source: desktopRecentSource(window.inkslide), open: file => viewer.open(file) });
  }
})();

// Leaving the page: write unsaved notes now. The write is asynchronous and the
// page may be gone before it ends, so the browser build first keeps the unsaved
// notes in localStorage at once (a checkpoint, read on the next open if it is the
// newer copy). If that fails (notes too large, storage full), the browser asks
// before it closes or reloads the page.
const flush = (): void => {
  if (!viewer.session) return;
  if (web) viewer.checkpoint();
  void viewer.save();
};
window.addEventListener('pagehide', flush);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
if (web) {
  window.addEventListener('beforeunload', e => {
    if (viewer.checkpoint()) return;
    e.preventDefault();
    e.returnValue = ''; // older browsers ask only with this
  });
}

// Electron: the window closes (or the app quits) only after the notes are
// written; if that fails, the user decides. pagehide cannot wait for a write.
if (window.inkslide) {
  window.inkslide.onCloseRequest(() => viewer.saveOrAsk('The notes could not be saved. Close anyway and lose the unsaved notes?'));
}

// For tests and debugging in the console.
(window as unknown as { inkslideViewer: typeof viewer }).inkslideViewer = viewer;
