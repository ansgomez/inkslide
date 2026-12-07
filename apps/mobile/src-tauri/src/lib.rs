//! Inkslide for iPad and Android: a Tauri 2 window around the web front end
//! (`apps/web/dist`). Sharing is the sharekit plugin, called from Rust; the
//! front end's adapter is `apps/web/src/platform/tauri.ts`.
//!
//! The web view has no fs plugin permission at all and no file dialog of its
//! own. The dialog plugin's open and save commands add every chosen file to
//! the fs scope, and on mobile the fs plugin reads and writes file and
//! content URLs without checking the scope, so any fs permission would let
//! the page read whatever the app can reach and overwrite the user's PDFs.
//! Every file access goes through the commands below instead:
//!
//! - `pick_file` opens the system picker and remembers the chosen file;
//!   `read_picked` reads only files picked that way in this session, once
//!   per pick (the list of picks not read yet is short and bounded).
//! - `read_notes` / `write_notes` take a notes key, not a path, and stay in
//!   `notes/` of the app data directory.
//! - `write_share_file` / `remove_share_file` take a checked file name and
//!   stay in the share folder; `share_pdf` hands such a file, written in this
//!   session, to the share sheet. The web view has no sharekit permission: the
//!   plugin's own command shares any file URL it is given.
//! - `save_pdf` opens the save dialog itself and writes only to the file
//!   chosen there, which the web view never sees.
//! - `set_deck` takes a Marp HTML deck (picked with `pick_file`, kind `deck`,
//!   and read with `read_picked`) and keeps it in memory, nothing written, as
//!   the one current deck under a fresh random token; the `deck:` scheme
//!   serves it to the page's sandboxed frame (see [`deck_response`]).
//!
//! The deck is untrusted HTML with its own scripts. What keeps it off the IPC
//! is the invoke key: Tauri refuses an invoke without it, and Tauri's init
//! scripts (the key and `__TAURI_INTERNALS__`) are injected into the main
//! frame only (`for_main_frame_only: true`), so the deck's frame never holds
//! the key. The deck frame may still see the web view's raw IPC handler (wry
//! exposes it to every frame on iOS and macOS, and Tauri counts a URL on a
//! registered scheme as local), so nothing here relies on the frame's origin
//! being refused. Rule: the invoke key and `__TAURI_INTERNALS__` must never
//! reach a frame: no init script injected into all frames (`..._for_all_frames`,
//! `js_init_script_on_all_frames`) and nothing that forwards them to the deck.
//! The rest keeps the deck off the network, the app's origin and its storage:
//! the page frames it with `sandbox="allow-scripts"` (no `allow-same-origin`,
//! so its origin is opaque), the deck's CSP has `connect-src 'none'` and
//! sandboxes the document again (`sandbox allow-scripts`) wherever it is
//! loaded, and the page's `frame-src` allows only the deck scheme. No
//! capability names the deck's origin.
//!
//! The dialog, fs and sharekit plugins are still used from Rust (`DialogExt`,
//! `FsExt`: content URIs on Android, security-scoped URLs on iOS; `ShareExt`).
//!
//! Known limit: on iOS and Android the dialog plugin's Rust API
//! (`blocking_pick_file`, `blocking_save_file`) reports a failed dialog (no
//! activity, a provider error) as `None`, the same as a cancel, so
//! `pick_file` and `save_pdf` answer such a failure as "cancelled" (null,
//! false) and the page shows nothing. The plugin gives no way to tell them
//! apart on top of these calls.

use std::borrow::Cow;
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, Runtime, State, Url, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_fs::{FsExt, OpenOptions};
use tauri_plugin_sharekit::{ShareExt, ShareFileOptions};

/// Suffix of a notes file (`NOTES_SUFFIX` of `@inkslide/annotate/io`).
const NOTES_SUFFIX: &str = ".notes.json";
/// Max. bytes of a notes key: the file name, with the suffix and a temp extension, stays far below 255.
const MAX_KEY_BYTES: usize = 200;
/// Max. bytes of a shared file's name (200 before ".pdf", as `shareName` of tauri.ts).
const MAX_SHARE_NAME_BYTES: usize = 204;
/// Max. size of a PDF the web view hands over (export, share): `MAX_FILE_BYTES`
/// of tauri.ts, which refuses larger files before encoding them. Android sends
/// base64, a string a third larger, and web views cap strings at a few hundred
/// MB; Tauri has also built the whole request before this check runs.
const MAX_FILE_BYTES: usize = 256 << 20;
/// Max. size of a picked PDF that `read_picked` reads: the whole file goes to
/// the web view in one response, and a document provider can stream without end.
const MAX_PICKED_PDF_BYTES: u64 = 512 << 20;
/// Max. size of a notes file (picked for import, or in the app data directory;
/// `MAX_NOTES_BYTES` of tauri.ts, and the desktop's limit for notes).
const MAX_NOTES_BYTES: u64 = 256 << 20;
/// Max. size of a Marp HTML deck (`read_picked`, `set_deck`). It sits in Rust
/// memory, is copied for each response, and again decoded in the web view's
/// content process: larger decks risk iOS killing the app.
const MAX_DECK_BYTES: usize = 128 << 20;

/// A notes key (the PDF's SHA-256 in hex, or `name-<safe name>`): 1 to 200 of `[A-Za-z0-9_-]`.
fn notes_key(key: &str) -> Result<&str, String> {
    let ok = !key.is_empty()
        && key.len() <= MAX_KEY_BYTES
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if ok { Ok(key) } else { Err(format!("invalid notes key: {key:?}")) }
}

/// A shared file's name: one plain path component ending in `.pdf`, no
/// separators, `:` or control characters (C0, DEL, C1), not hidden, at most 204 bytes.
fn share_name(name: &str) -> Result<&str, String> {
    let base = name.strip_suffix(".pdf").unwrap_or("");
    let ok = !base.is_empty()
        && name.len() <= MAX_SHARE_NAME_BYTES
        && !name.starts_with('.')
        && !name.starts_with(' ')
        && !name.chars().any(|c| matches!(c, '/' | '\\' | ':') || c.is_control())
        && Path::new(name).file_name().and_then(|f| f.to_str()) == Some(name);
    if ok { Ok(name) } else { Err(format!("invalid file name: {name:?}")) }
}

/// Decodes a percent-encoded header value (`encodeURIComponent` in the web view).
fn percent_decode(value: &str) -> Result<String, String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok());
            let byte = hex.and_then(|h| u8::from_str_radix(h, 16).ok());
            out.push(byte.ok_or_else(|| format!("bad percent-encoding: {value:?}"))?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| format!("not UTF-8: {value:?}"))
}

/// The file bytes and name of a request, in one of two forms:
/// - a raw body with the name percent-encoded in the `name` header (iOS, desktop);
/// - JSON `{ name, data }` with `data` a base64 string (Android, where Tauri
///   has no raw bodies).
/// A JSON number array is refused: Tauri would hold it as a `serde_json::Value`
/// of ~32 bytes per byte, unbounded, before any check here.
fn payload<'a>(body: &'a InvokeBody, name_header: Option<&str>) -> Result<(Cow<'a, [u8]>, String), String> {
    match body {
        InvokeBody::Raw(bytes) => {
            if bytes.len() > MAX_FILE_BYTES {
                return Err("file too large".into());
            }
            let name = name_header.ok_or("missing name header")?;
            Ok((Cow::Borrowed(bytes), percent_decode(name)?))
        }
        InvokeBody::Json(json) => {
            let name = json.get("name").and_then(|n| n.as_str()).ok_or("missing name")?.to_owned();
            let bytes = match json.get("data") {
                Some(serde_json::Value::String(b64)) => {
                    if b64.len() > MAX_FILE_BYTES.div_ceil(3) * 4 {
                        return Err("file too large".into());
                    }
                    base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| format!("bad base64: {e}"))?
                }
                _ => return Err("missing data: a base64 string".into()),
            };
            if bytes.len() > MAX_FILE_BYTES {
                return Err("file too large".into());
            }
            Ok((Cow::Owned(bytes), name))
        }
    }
}

/// [`payload`] of a request.
fn request_payload<'a>(request: &'a Request<'_>) -> Result<(Cow<'a, [u8]>, String), String> {
    let header = request.headers().get("name").and_then(|v| v.to_str().ok());
    payload(request.body(), header)
}

/// A temp file name next to `file`, unique within this process and run.
fn temp_name(file: &str) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("{file}.{nanos:x}{:x}.tmp", COUNTER.fetch_add(1, Ordering::Relaxed))
}

/// Writes `data` to `dir/file` through a temp file (flushed to disk), renames
/// it, then flushes the directory so the rename survives a power cut.
fn write_atomic(dir: &Path, file: &str, data: &[u8]) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    replace_file(&dir.join(file), |f| f.write_all(data))
}

/// Replaces the file `path` with what `fill` writes: into a new temp file next
/// to it (flushed to disk), renamed over it, then the folder flushed so the
/// rename survives a power cut. Until the rename `path` is untouched, so a
/// failed write leaves it as it was (and the temp file is removed). A link at
/// `path` is replaced, not written through.
fn replace_file(path: &Path, fill: impl FnOnce(&mut fs::File) -> std::io::Result<()>) -> std::io::Result<()> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("not a file: {}", path.display())));
    };
    // At most 100 bytes of the name, so the temp file's name stays below 255.
    let name = name.to_string_lossy();
    let mut end = name.len().min(100);
    while !name.is_char_boundary(end) {
        end -= 1;
    }
    let tmp = dir.join(temp_name(&name[..end]));
    let result = (|| {
        let mut f = fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        fill(&mut f)?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
        return result;
    }
    sync_dir(dir);
    Ok(())
}

/// The local path of a file the save dialog picked, or the target back if it
/// has none (an Android content URI).
fn local_path(target: FilePath) -> Result<PathBuf, FilePath> {
    match target {
        FilePath::Path(path) => Ok(path),
        FilePath::Url(url) if url.scheme() == "file" => url.to_file_path().map_err(|()| FilePath::Url(url)),
        other => Err(other),
    }
}

/// fsync of a directory, where the platform supports it (not on Windows, where
/// a directory can not be opened as a file); errors are ignored, the data is
/// already written.
fn sync_dir(dir: &Path) {
    if let Ok(d) = fs::File::open(dir) {
        let _ = d.sync_all();
    }
}

/// Where shared files go. iOS: the app's tmp/, where the share plugin copies
/// the file to anyway. Elsewhere: cache/share/ (on Android the plugin copies
/// it into the cache root for its FileProvider).
fn share_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    #[cfg(target_os = "ios")]
    let dir = app.path().temp_dir();
    #[cfg(not(target_os = "ios"))]
    let dir = app.path().app_cache_dir().map(|d| d.join("share"));
    dir.map_err(|e| e.to_string())
}

/// Names of the files `write_share_file` wrote to the share folder in this
/// session and `remove_share_file` has not removed: the only ones `share_pdf` shares.
#[derive(Default)]
struct Shared(Mutex<HashSet<String>>);

impl Shared {
    fn add(&self, name: &str) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).insert(name.to_owned());
    }

    fn remove(&self, name: &str) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).remove(name);
    }

    fn check(&self, name: &str) -> Result<(), String> {
        let shared = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if shared.contains(name) { Ok(()) } else { Err(format!("not a file written for sharing: {name:?}")) }
    }
}

/// The file URL of `dir/name` for the share plugin, if that is a regular file
/// (not a link, which could point anywhere).
fn shared_file_url(dir: &Path, name: &str) -> Result<String, String> {
    let path = dir.join(share_name(name)?);
    let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() {
        return Err(format!("not a regular file: {name:?}"));
    }
    Url::from_file_path(&path).map(String::from).map_err(|()| format!("no file URL for {name:?}"))
}

fn notes_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("notes"))
}

/// A kind of file the web view may ask the picker for.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Pdf,
    Notes,
    /// A Marp HTML deck, for `set_deck`.
    Deck,
}

impl Kind {
    fn parse(kind: &str) -> Result<Self, String> {
        match kind {
            "pdf" => Ok(Self::Pdf),
            "notes" => Ok(Self::Notes),
            "deck" => Ok(Self::Deck),
            _ => Err(format!("unknown kind of file: {kind:?}")),
        }
    }

    /// The picker's filter.
    fn filter(self) -> (&'static str, &'static [&'static str]) {
        match self {
            Self::Pdf => ("PDF", &["pdf"]),
            Self::Notes => ("Notes", &["json"]),
            Self::Deck => ("Marp deck", &["html", "htm"]),
        }
    }

    /// The most `read_picked` reads of such a file.
    fn max_bytes(self) -> u64 {
        match self {
            Self::Pdf => MAX_PICKED_PDF_BYTES,
            Self::Notes => MAX_NOTES_BYTES,
            Self::Deck => MAX_DECK_BYTES as u64,
        }
    }
}

/// How many picked files wait to be read at most; the oldest is forgotten
/// first. The web view reads each one right after picking it.
const MAX_PICKED: usize = 8;

/// Files picked with `pick_file` and not read yet, with their kind, by the id
/// handed to the web view (oldest first). Reading one consumes it: a file is
/// read once per pick (a failed read keeps it), and the list stays short over a long session.
#[derive(Default)]
struct Picked(Mutex<VecDeque<(String, FilePath, Kind)>>);

impl Picked {
    fn add(&self, file: FilePath, kind: Kind) -> String {
        let id = file.to_string();
        let mut picked = self.0.lock().unwrap_or_else(|e| e.into_inner());
        picked.retain(|(other, _, _)| *other != id);
        if picked.len() >= MAX_PICKED {
            picked.pop_front();
        }
        picked.push_back((id.clone(), file, kind));
        id
    }

    fn take(&self, id: &str) -> Result<(FilePath, Kind), String> {
        let mut picked = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let i = picked.iter().position(|(other, _, _)| other == id).ok_or("not a file picked in this session")?;
        let (_, file, kind) = picked.remove(i).expect("an index from position()");
        Ok((file, kind))
    }
}

/// Opens the system picker for a PDF, a notes file or a Marp deck; the picked file's path
/// or URI (also its id for `read_picked`), null if cancelled.
#[tauri::command]
async fn pick_file<R: Runtime>(app: AppHandle<R>, picked: State<'_, Picked>, kind: String) -> Result<Option<String>, String> {
    let kind = Kind::parse(&kind)?;
    let (name, extensions) = kind.filter();
    Ok(app.dialog().file().add_filter(name, extensions).blocking_pick_file().map(|f| picked.add(f, kind)))
}

/// Options to read a file. `OpenOptions::new()` of plugin-fs has `read: false`
/// (only its JSON form defaults to true), which `std` refuses to open.
fn read_options() -> OpenOptions {
    let mut opts = OpenOptions::new();
    opts.read(true);
    opts
}

/// All bytes of `reader`, an error if there are more than `limit`. Reads at
/// most one byte over it, whatever the file claims to be (a document provider
/// can stream without end).
fn read_limited(reader: impl Read, limit: u64) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(limit.saturating_add(1)).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("the file is larger than {} MB", limit >> 20),
        ));
    }
    Ok(bytes)
}

/// All bytes of the file `open` opens with [`read_options`], at most `limit` (see [`read_limited`]).
fn read_all(open: impl FnOnce(OpenOptions) -> std::io::Result<fs::File>, limit: u64) -> std::io::Result<Vec<u8>> {
    read_limited(open(read_options())?, limit)
}

/// The bytes of a file picked with `pick_file` in this session (at most
/// [`Kind::max_bytes`] of its kind), once per pick; any other path is refused.
#[tauri::command]
async fn read_picked<R: Runtime>(app: AppHandle<R>, picked: State<'_, Picked>, id: String) -> Result<Response, String> {
    let (file, kind) = picked.take(&id)?;
    let bytes = match read_all(|opts| app.fs().open(file.clone(), opts), kind.max_bytes()) {
        Ok(bytes) => bytes,
        Err(e) => {
            picked.add(file, kind); // a failed read does not use up the pick: it can be tried again
            return Err(e.to_string());
        }
    };
    #[cfg(target_os = "ios")]
    let _ = app.fs().stop_accessing_security_scoped_resource(file);
    #[cfg(not(target_os = "ios"))]
    drop(file);
    Ok(Response::new(bytes))
}

/// Reads the notes of a PDF (app data `notes/<key>.notes.json`, at most
/// `MAX_NOTES_BYTES`); null if there are none.
#[tauri::command]
async fn read_notes<R: Runtime>(app: AppHandle<R>, key: String) -> Result<Option<String>, String> {
    let path = notes_dir(&app)?.join(format!("{}{NOTES_SUFFIX}", notes_key(&key)?));
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let bytes = read_limited(file, MAX_NOTES_BYTES).map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map(Some).map_err(|_| "the notes file is not UTF-8".to_owned())
}

/// Writes the notes of a PDF: app data `notes/<key>.notes.json`, at most
/// `MAX_NOTES_BYTES` (what `read_notes` reads back).
#[tauri::command]
async fn write_notes<R: Runtime>(app: AppHandle<R>, key: String, text: String) -> Result<(), String> {
    let key = notes_key(&key)?;
    if text.len() as u64 > MAX_NOTES_BYTES {
        return Err(format!("the notes are larger than {} MB", MAX_NOTES_BYTES >> 20));
    }
    write_atomic(&notes_dir(&app)?, &format!("{key}{NOTES_SUFFIX}"), text.as_bytes()).map_err(|e| e.to_string())
}

/// Writes a PDF to the share folder under a checked name (see [`payload`]), for `share_pdf`.
#[tauri::command]
async fn write_share_file<R: Runtime>(app: AppHandle<R>, shared: State<'_, Shared>, request: Request<'_>) -> Result<(), String> {
    let (bytes, name) = request_payload(&request)?;
    write_atomic(&share_dir(&app)?, share_name(&name)?, &bytes).map_err(|e| e.to_string())?;
    shared.add(&name);
    Ok(())
}

/// Hands a PDF that `write_share_file` wrote in this session to the share
/// sheet, titled with its file name. The plugin's errors are passed on as they
/// are (its "Share cancelled" when the user dismissed the sheet).
#[tauri::command]
async fn share_pdf<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    shared: State<'_, Shared>,
    name: String,
) -> Result<(), String> {
    shared.check(&name)?;
    let url = shared_file_url(&share_dir(&app)?, &name)?;
    let options = ShareFileOptions { mime_type: Some("application/pdf".into()), title: Some(name), position: None };
    app.share().share_file(window, url, options).map_err(|e| e.to_string())
}

/// Removes a file from the share folder; a missing file is no error.
#[tauri::command]
async fn remove_share_file<R: Runtime>(app: AppHandle<R>, shared: State<'_, Shared>, name: String) -> Result<(), String> {
    let path = share_dir(&app)?.join(share_name(&name)?);
    shared.remove(&name);
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// Asks where to save a PDF (see [`payload`]; the name is the suggested one)
/// and writes it there; false if the user cancelled. The target is only the
/// file picked in this dialog, which the web view never sees.
///
/// A local file (the desktop) is replaced through a temp file and a rename
/// (`replace_file`): a failed export leaves an existing file as it was.
/// A content URI (Android's Storage Access Framework) has no rename or atomic
/// replace, so it is opened with mode "wt" and written in place, but only once
/// the whole PDF is decoded and checked in memory (`payload`): nothing can fail
/// on our side after the old content is gone. Left: if the provider itself
/// fails mid-write (storage full, a cloud provider disconnecting), the file
/// picked in the dialog keeps a partial PDF and the export reports the error.
/// The dialog creates a new document unless the user picks an existing one.
#[tauri::command]
async fn save_pdf<R: Runtime>(app: AppHandle<R>, request: Request<'_>) -> Result<bool, String> {
    let (bytes, name) = request_payload(&request)?;
    let Some(target) = app.dialog().file().set_file_name(name).add_filter("PDF", &["pdf"]).blocking_save_file() else {
        return Ok(false);
    };
    match local_path(target) {
        Ok(path) => replace_file(&path, |f| f.write_all(&bytes)).map_err(|e| e.to_string())?,
        Err(uri) => {
            let mut opts = OpenOptions::new();
            opts.read(false).write(true).create(true).truncate(true);
            let mut file = app.fs().open(uri, opts).map_err(|e| e.to_string())?;
            file.write_all(&bytes).and_then(|()| file.sync_all()).map_err(|e| e.to_string())?;
        }
    }
    Ok(true)
}

/// The helper script injected into every served deck (`apps/web/src/deck/helper.js`): it tells
/// the page the deck's slides and fragments and steps through them on the page's messages.
const HELPER: &str = include_str!("../../../web/src/deck/helper.js");

/// The CSP of a served deck: its own inline scripts and styles, images, media and fonts as
/// `data:` or `blob:` only; nothing from the network (fonts from the web fall back to local
/// ones), no requests at all (`connect-src 'none'`: no `ipc:`), no frames, forms or `<base>`.
/// `sandbox allow-scripts` keeps the document sandboxed with an opaque origin even where the
/// frame's own `sandbox` attribute is missing or it is loaded on its own (a URL on the `deck`
/// scheme otherwise counts as a local origin for Tauri's IPC).
const DECK_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; \
                        img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; \
                        frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts";

/// The current deck: its token (32 hex characters, the path the scheme serves it under) and HTML.
#[derive(Debug)]
struct Deck {
    token: String,
    html: Vec<u8>,
}

/// The one deck the `deck:` scheme serves, if any; `set_deck` replaces it. Shared as an `Arc`
/// so a response is built without holding the lock.
#[derive(Default)]
struct CurrentDeck(Mutex<Option<Arc<Deck>>>);

impl CurrentDeck {
    /// Makes `html` the current deck under a fresh token, which it returns. A deck over
    /// `MAX_DECK_BYTES` is refused and the current one kept.
    fn set(&self, html: Cow<'_, [u8]>) -> Result<String, String> {
        if html.len() > MAX_DECK_BYTES {
            return Err(format!("the deck is larger than {} MB", MAX_DECK_BYTES >> 20));
        }
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|e| format!("no random token: {e}"))?;
        let token: String = random.iter().map(|b| format!("{b:02x}")).collect();
        let deck = Deck { token: token.clone(), html: html.into_owned() };
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(deck));
        Ok(token)
    }

    fn get(&self) -> Option<Arc<Deck>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

/// A response of the `deck:` scheme, built by [`deck_response`].
struct DeckResponse {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
}

/// `html` with `<script>HELPER</script>` before its last `</body>` (any case), or at the end if
/// it has none. The search is on bytes: `</body>` is ASCII, which UTF-8 never has inside a
/// multi-byte character, so any bytes are fine.
fn with_helper(html: &[u8]) -> Vec<u8> {
    const END: &[u8] = b"</body>";
    let at = html.windows(END.len()).rposition(|w| w.eq_ignore_ascii_case(END)).unwrap_or(html.len());
    let mut out = Vec::with_capacity(html.len() + HELPER.len() + 17);
    out.extend_from_slice(&html[..at]);
    out.extend_from_slice(b"<script>");
    out.extend_from_slice(HELPER.as_bytes());
    out.extend_from_slice(b"</script>");
    out.extend_from_slice(&html[at..]);
    out
}

/// The `deck:` scheme's answer to a request (`method`, URL `path`): only `GET /<token>/index.html`
/// of the current deck is served (200, the deck with the helper script, `DECK_CSP`); any other
/// method, path or token, or no deck, is a 404 with no body. The path must match exactly: no
/// other file, no `..`, no case change. Each response carries the CSP and `no-store`.
fn deck_response(current: Option<&Deck>, method: &str, path: &str) -> DeckResponse {
    let mut headers = vec![("Content-Security-Policy", DECK_CSP.to_owned()), ("Cache-Control", "no-store".to_owned())];
    match current.filter(|deck| method == "GET" && path == format!("/{}/index.html", deck.token)) {
        Some(deck) => {
            headers.push(("Content-Type", "text/html; charset=utf-8".to_owned()));
            DeckResponse { status: 200, headers, body: with_helper(&deck.html) }
        }
        None => DeckResponse { status: 404, headers, body: Vec::new() },
    }
}

/// Makes a Marp HTML deck the current one for the `deck:` scheme (see [`payload`]; the name is
/// not used: the page keeps it) and returns its token, fresh for each call. The previous deck is
/// dropped; nothing is written. The page builds the frame URL from the token:
/// `deck://localhost/<token>/index.html` (iOS, macOS, Linux) or
/// `http://deck.localhost/<token>/index.html` (Android, Windows).
#[tauri::command]
async fn set_deck(current: State<'_, CurrentDeck>, request: Request<'_>) -> Result<String, String> {
    let (bytes, _name) = request_payload(&request)?;
    current.set(bytes)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_sharekit::init())
        .manage(Picked::default())
        .manage(Shared::default())
        .manage(CurrentDeck::default())
        // The deck frame's documents (see deck_response). The response is built on a blocking
        // thread: it copies the deck (up to MAX_DECK_BYTES), which should not hold up the web view.
        .register_asynchronous_uri_scheme_protocol("deck", |ctx, request, responder| {
            let deck = ctx.app_handle().state::<CurrentDeck>().get();
            let (method, path) = (request.method().as_str().to_owned(), request.uri().path().to_owned());
            tauri::async_runtime::spawn_blocking(move || {
                let r = deck_response(deck.as_deref(), &method, &path);
                let mut response = tauri::http::Response::builder().status(r.status);
                for (name, value) in r.headers {
                    response = response.header(name, value);
                }
                let fallback = || tauri::http::Response::builder().status(500).body(Vec::new()).expect("a bare 500");
                responder.respond(response.body(r.body).unwrap_or_else(|_| fallback()));
            });
        })
        .setup(|_app| {
            // The smoke test (apps/mobile/test/smoke.mjs, built with --features smoke) can not use
            // the picker: it hands over one file as if picked.
            #[cfg(feature = "smoke")]
            if let Some(path) = std::env::var_os("INKSLIDE_SMOKE_PICK") {
                _app.state::<Picked>().add(FilePath::from(PathBuf::from(path)), Kind::Pdf);
            }
            Ok(())
        })
        // build.rs lists the same commands (an `allow-<command>` permission each).
        .invoke_handler(tauri::generate_handler![
            pick_file, read_picked, read_notes, write_notes, save_pdf, write_share_file, share_pdf, remove_share_file,
            set_deck
        ])
        .run(tauri::generate_context!())
        .expect("error while running Inkslide");
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn notes_keys() {
        let sha = "0123456789abcdef".repeat(4);
        assert_eq!(notes_key(&sha), Ok(sha.as_str()));
        assert!(notes_key("name-Lecture_1_pdf").is_ok());
        assert!(notes_key(&"x".repeat(200)).is_ok());
        for bad in ["", "..", ".", "a/b", "a\\b", "../x", "/etc/passwd", "a.b", "a b", "a\0b", "Ä", "C:x"] {
            assert!(notes_key(bad).is_err(), "{bad:?}");
        }
        assert!(notes_key(&"x".repeat(201)).is_err());
    }

    #[test]
    fn share_names() {
        for good in ["deck-notes.pdf", "My deck (1).pdf", "講義.pdf", "a..b.pdf", "x.notes.json.pdf"] {
            assert_eq!(share_name(good), Ok(good));
        }
        assert!(share_name(&format!("{}.pdf", "x".repeat(200))).is_ok());
        for bad in [
            "", ".pdf", "..pdf", "../a.pdf", "a/b.pdf", "a\\b.pdf", "/tmp/a.pdf", "C:a.pdf", ".hidden.pdf",
            " a.pdf", "a\nb.pdf", "a\0.pdf", "a\u{85}.pdf", "a\u{9f}.pdf", "a.PDF", "a.pdf/", "a.json", "..", ".",
        ] {
            assert!(share_name(bad).is_err(), "{bad:?}");
        }
        assert!(share_name(&format!("{}.pdf", "x".repeat(201))).is_err());
    }

    /// The same cases as apps/web/test/tauri-adapter.test.ts: what the front
    /// end's `shareName` makes of each input is accepted here, the input itself
    /// (where marked bad) is not.
    #[test]
    fn share_names_match_the_front_end() {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../test/share-names.json")).expect("share-names.json");
        assert!(cases.len() > 10);
        for case in cases {
            let (input, output) = (case["input"].as_str().unwrap(), case["output"].as_str().unwrap());
            assert_eq!(share_name(output), Ok(output), "output of {input:?}");
            if case["bad"].as_bool() == Some(true) {
                assert!(share_name(input).is_err(), "{input:?}");
            }
        }
    }

    #[test]
    fn percent_decoding() {
        assert_eq!(percent_decode("My%20deck%20%231.pdf").unwrap(), "My deck #1.pdf");
        assert_eq!(percent_decode("%E8%AC%9B.pdf").unwrap(), "講.pdf");
        assert_eq!(percent_decode("..%2Fx.pdf").unwrap(), "../x.pdf"); // decoded, then rejected by share_name
        assert!(percent_decode("a%2").is_err());
        assert!(percent_decode("a%zz").is_err());
        assert!(percent_decode("%FF").is_err());
    }

    #[test]
    fn payload_raw_with_name_header() {
        let body = InvokeBody::Raw(vec![37, 80, 68, 70]);
        let (bytes, name) = payload(&body, Some("My%20deck.pdf")).unwrap();
        assert_eq!((&*bytes, name.as_str()), (&[37u8, 80, 68, 70][..], "My deck.pdf"));
        assert!(payload(&body, None).is_err());
    }

    #[test]
    fn payload_json_base64() {
        let body = InvokeBody::Json(json!({ "name": "a.pdf", "data": "JVBERg==" }));
        let (bytes, name) = payload(&body, None).unwrap();
        assert_eq!((&*bytes, name.as_str()), (&b"%PDF"[..], "a.pdf"));
        let empty = InvokeBody::Json(json!({ "name": "a.pdf", "data": "" }));
        assert!(payload(&empty, None).unwrap().0.is_empty());
        for bad in ["JVBERg=", "%%%%", "JVBE Rg=="] {
            assert!(payload(&InvokeBody::Json(json!({ "name": "a.pdf", "data": bad })), None).is_err(), "{bad}");
        }
    }

    #[test]
    fn payload_refuses_number_arrays() {
        let body = InvokeBody::Json(json!({ "name": "a.pdf", "data": [0, 37, 255] }));
        assert!(payload(&body, None).is_err());
    }

    #[test]
    fn payload_size_limit() {
        // Base64 of exactly MAX_FILE_BYTES zero bytes (256 MiB is 1 mod 3: the last group is "AA==").
        assert_eq!(MAX_FILE_BYTES % 3, 1);
        let body = "A".repeat(MAX_FILE_BYTES.div_ceil(3) * 4 - 4);
        let ok = InvokeBody::Json(json!({ "name": "a.pdf", "data": format!("{body}AA==") }));
        assert_eq!(payload(&ok, None).unwrap().0.len(), MAX_FILE_BYTES);
        let one_more = InvokeBody::Json(json!({ "name": "a.pdf", "data": format!("{body}AAA=") }));
        assert!(payload(&one_more, None).is_err());
        let longer = InvokeBody::Json(json!({ "name": "a.pdf", "data": format!("{body}AAAAAAAA") }));
        assert!(payload(&longer, None).is_err());
        assert!(payload(&InvokeBody::Raw(vec![0; MAX_FILE_BYTES + 1]), Some("a.pdf")).is_err());
        assert!(payload(&InvokeBody::Raw(vec![0; MAX_FILE_BYTES]), Some("a.pdf")).is_ok());
    }

    /// The read path of `read_picked`, with the options turned into std's as plugin-fs does on
    /// the desktop and for iOS file URLs (Android content URIs map them to mode "r").
    #[test]
    fn reads_a_file_with_the_read_options() {
        let path = std::env::temp_dir().join(temp_name("inkslide-read-test.pdf"));
        fs::write(&path, b"%PDF-1.4 test").unwrap();
        let bytes = read_all(|opts| std::fs::OpenOptions::from(opts).open(&path), 13);
        let over = read_all(|opts| std::fs::OpenOptions::from(opts).open(&path), 12);
        fs::remove_file(&path).unwrap();
        assert_eq!(bytes.unwrap(), b"%PDF-1.4 test");
        assert!(over.is_err());
        // What the read path did before: plugin-fs's OpenOptions::new() alone does not read.
        assert!(std::fs::OpenOptions::from(OpenOptions::new()).open(std::env::temp_dir()).is_err());
    }

    #[test]
    fn reads_at_most_one_byte_over_the_limit() {
        assert_eq!(read_limited(&b""[..], 0).unwrap(), b"");
        assert_eq!(read_limited(&b"abc"[..], 3).unwrap(), b"abc");
        let err = read_limited(&b"abcd"[..], 3).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        // An endless stream (a document provider can return one) stops at limit + 1 bytes.
        struct Endless(u64);
        impl Read for Endless {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.0 += buf.len() as u64;
                Ok(buf.len())
            }
        }
        let mut endless = Endless(0);
        let err = read_limited(&mut endless, 1 << 20).unwrap_err();
        assert_eq!(err.to_string(), "the file is larger than 1 MB");
        assert_eq!(endless.0, (1 << 20) + 1);
    }

    #[test]
    fn limits_by_kind() {
        assert_eq!(Kind::Pdf.max_bytes(), 512 << 20);
        assert_eq!(Kind::Notes.max_bytes(), 256 << 20);
        assert_eq!(MAX_NOTES_BYTES, MAX_FILE_BYTES as u64);
    }

    #[test]
    fn payload_json_needs_name_and_data() {
        assert!(payload(&InvokeBody::Json(json!({ "data": "" })), Some("a.pdf")).is_err());
        assert!(payload(&InvokeBody::Json(json!({ "name": "a.pdf" })), None).is_err());
        assert!(payload(&InvokeBody::Json(json!({ "name": "a.pdf", "data": { "0": 1 } })), None).is_err());
        assert!(payload(&InvokeBody::Json(json!([1, 2])), None).is_err());
    }

    #[test]
    fn picker_kinds() {
        assert_eq!(Kind::parse("pdf").map(Kind::filter), Ok(("PDF", &["pdf"][..])));
        assert_eq!(Kind::parse("notes").map(Kind::filter), Ok(("Notes", &["json"][..])));
        assert!(Kind::parse("any").is_err());
    }

    #[test]
    fn reads_only_picked_files() {
        let picked = Picked::default();
        assert!(picked.take("/etc/passwd").is_err());
        let id = picked.add(FilePath::from(PathBuf::from("/home/me/deck.pdf")), Kind::Pdf);
        assert_eq!(id, "/home/me/deck.pdf");
        assert!(picked.take("/home/me/other.pdf").is_err());
        assert_eq!(picked.take(&id).map(|(_, kind)| kind), Ok(Kind::Pdf));
        let url = picked.add("content://com.android.providers/document/42".parse::<FilePath>().unwrap(), Kind::Notes);
        assert!(picked.take("content://com.android.providers/document/43").is_err());
        assert_eq!(picked.take(&url).map(|(_, kind)| kind), Ok(Kind::Notes));
    }

    #[test]
    fn a_pick_is_read_once() {
        let picked = Picked::default();
        let id = picked.add(FilePath::from(PathBuf::from("/home/me/deck.pdf")), Kind::Pdf);
        assert!(picked.take(&id).is_ok());
        assert!(picked.take(&id).is_err());
        // Picked again: readable again, once; the kind is the latest pick's.
        picked.add(FilePath::from(PathBuf::from("/home/me/deck.pdf")), Kind::Pdf);
        picked.add(FilePath::from(PathBuf::from("/home/me/deck.pdf")), Kind::Notes);
        assert_eq!(picked.take(&id).map(|(_, kind)| kind), Ok(Kind::Notes));
        assert!(picked.take(&id).is_err());
    }

    #[test]
    fn unread_picks_stay_bounded() {
        let picked = Picked::default();
        let ids: Vec<String> =
            (0..100).map(|i| picked.add(FilePath::from(PathBuf::from(format!("/p/{i}.pdf"))), Kind::Pdf)).collect();
        assert_eq!(picked.0.lock().unwrap().len(), MAX_PICKED);
        // The oldest are forgotten, the latest kept.
        assert!(picked.take(&ids[0]).is_err());
        assert!(picked.take(&ids[100 - MAX_PICKED - 1]).is_err());
        for id in &ids[100 - MAX_PICKED..] {
            assert!(picked.take(id).is_ok(), "{id}");
        }
        assert!(picked.0.lock().unwrap().is_empty());
    }

    #[test]
    fn shares_only_files_written_for_sharing() {
        let shared = Shared::default();
        assert!(shared.check("a.pdf").is_err());
        shared.add("a.pdf");
        assert!(shared.check("a.pdf").is_ok());
        assert!(shared.check("b.pdf").is_err());
        shared.remove("a.pdf");
        assert!(shared.check("a.pdf").is_err());
    }

    #[test]
    fn shared_file_urls() {
        let dir = std::env::temp_dir().join(format!("inkslide-test-{}", temp_name("s")));
        write_atomic(&dir, "My deck #1.pdf", b"%PDF").unwrap();
        let url = shared_file_url(&dir, "My deck #1.pdf").unwrap();
        assert!(url.starts_with("file:///") && url.ends_with("/My%20deck%20%231.pdf"), "{url}");
        assert_eq!(Url::parse(&url).unwrap().to_file_path().unwrap(), dir.join("My deck #1.pdf"));
        // Missing, not a share name, a folder.
        assert!(shared_file_url(&dir, "missing.pdf").is_err());
        assert!(shared_file_url(&dir, "../My deck #1.pdf").is_err());
        fs::create_dir(dir.join("d.pdf")).unwrap();
        assert!(shared_file_url(&dir, "d.pdf").is_err());
        // A link, even to a file in the folder.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.join("My deck #1.pdf"), dir.join("link.pdf")).unwrap();
            assert!(shared_file_url(&dir, "link.pdf").is_err());
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn writes_atomically_and_leaves_no_temp_file() {
        let dir = std::env::temp_dir().join(format!("inkslide-test-{}", temp_name("w")));
        write_atomic(&dir, "a.notes.json", b"one").unwrap();
        write_atomic(&dir, "a.notes.json", b"two").unwrap();
        assert_eq!(fs::read(dir.join("a.notes.json")).unwrap(), b"two");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        // A rename onto a directory fails; the temp file is removed.
        fs::create_dir(dir.join("d")).unwrap();
        assert!(write_atomic(&dir, "d", b"x").is_err());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// save_pdf to a local file: a failed export leaves the existing file as it was.
    #[test]
    fn a_failed_replace_keeps_the_old_file() {
        let dir = std::env::temp_dir().join(format!("inkslide-test-{}", temp_name("r")));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("deck-notes.pdf");
        fs::write(&path, b"old PDF").unwrap();
        // The write fails half way (storage full, say).
        let failed = replace_file(&path, |f| {
            f.write_all(b"%PDF-1.7 half")?;
            Err(std::io::Error::other("No space left on device"))
        });
        assert_eq!(failed.unwrap_err().to_string(), "No space left on device");
        assert_eq!(fs::read(&path).unwrap(), b"old PDF");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1); // no temp file left
        replace_file(&path, |f| f.write_all(b"new PDF")).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new PDF");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        // A long name (the temp file's name is cut) and a folder that is not there.
        let long = dir.join(format!("{}.pdf", "講".repeat(80)));
        replace_file(&long, |f| f.write_all(b"x")).unwrap();
        assert_eq!(fs::read(&long).unwrap(), b"x");
        assert!(replace_file(&dir.join("missing").join("a.pdf"), |f| f.write_all(b"x")).is_err());
        assert!(replace_file(Path::new("/"), |f| f.write_all(b"x")).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A link where the export goes is replaced; the file it points to is not written.
    #[cfg(unix)]
    #[test]
    fn replace_does_not_write_through_a_link() {
        let dir = std::env::temp_dir().join(format!("inkslide-test-{}", temp_name("l")));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("important.docx"), b"keep").unwrap();
        std::os::unix::fs::symlink(dir.join("important.docx"), dir.join("deck-notes.pdf")).unwrap();
        replace_file(&dir.join("deck-notes.pdf"), |f| f.write_all(b"%PDF")).unwrap();
        assert_eq!(fs::read(dir.join("important.docx")).unwrap(), b"keep");
        assert!(fs::symlink_metadata(dir.join("deck-notes.pdf")).unwrap().file_type().is_file());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn save_targets() {
        assert_eq!(local_path(FilePath::from(PathBuf::from("/home/me/a.pdf"))).ok(), Some(PathBuf::from("/home/me/a.pdf")));
        let file_url = "file:///home/me/My%20deck.pdf".parse::<FilePath>().unwrap();
        assert_eq!(local_path(file_url).ok(), Some(PathBuf::from("/home/me/My deck.pdf")));
        let uri = "content://com.android.providers.downloads.documents/document/42".parse::<FilePath>().unwrap();
        assert_eq!(local_path(uri.clone()).err().map(|f| f.to_string()), Some(uri.to_string()));
    }

    #[test]
    fn kind_deck_filter_and_limit() {
        assert_eq!(Kind::parse("deck"), Ok(Kind::Deck));
        assert_eq!(Kind::Deck.filter(), ("Marp deck", &["html", "htm"][..]));
        assert_eq!(Kind::Deck.max_bytes(), 128 << 20);
        assert_eq!(MAX_DECK_BYTES as u64, Kind::Deck.max_bytes()); // what read_picked hands over, set_deck takes
    }

    #[test]
    fn set_deck_rejects_oversize() {
        let current = CurrentDeck::default();
        assert!(current.set(Cow::Borrowed(&vec![b' '; MAX_DECK_BYTES + 1][..])).is_err());
        assert!(current.get().is_none());
        let token = current.set(Cow::Owned(b"<p>one</p>".to_vec())).unwrap();
        assert!(current.set(Cow::Borrowed(&vec![b' '; MAX_DECK_BYTES + 1][..])).is_err());
        // A refused deck leaves the current one as it was.
        assert_eq!(current.get().map(|d| d.token.clone()), Some(token));
        assert!(current.set(Cow::Owned(vec![b' '; MAX_DECK_BYTES])).is_ok());
    }

    #[test]
    fn deck_tokens_are_fresh_hex() {
        let current = CurrentDeck::default();
        let one = current.set(Cow::Owned(b"a".to_vec())).unwrap();
        let two = current.set(Cow::Owned(b"a".to_vec())).unwrap();
        assert_ne!(one, two);
        for token in [&one, &two] {
            assert_eq!(token.len(), 32, "{token}");
            assert!(token.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)), "{token}");
        }
    }

    fn count(haystack: &[u8], needle: &[u8]) -> usize {
        haystack.windows(needle.len()).filter(|w| *w == needle).count()
    }

    fn index_of(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        haystack.windows(needle.len()).position(|w| w == needle)
    }

    #[test]
    fn deck_response_serves_only_current_token() {
        let current = CurrentDeck::default();
        let old = current.set(Cow::Owned(b"<p>old</p>".to_vec())).unwrap();
        let html = "<html><body><p>Slide \u{8b1b}</p><script>x = '</body>'</script>\n</BODY></html>\n";
        let token = current.set(Cow::Owned(html.as_bytes().to_vec())).unwrap();
        let deck = current.get().unwrap();
        let index = format!("/{token}/index.html");

        let ok = deck_response(Some(&deck), "GET", &index);
        assert_eq!(ok.status, 200);
        let helper = format!("<script>{HELPER}</script>");
        assert_eq!(count(&ok.body, HELPER.as_bytes()), 1);
        // Before the last `</body>` (any case), the rest of the deck as it was.
        let expected = html.replacen("\n</BODY>", &format!("\n{helper}</BODY>"), 1);
        assert_eq!(String::from_utf8(ok.body).unwrap(), expected);

        // No `</body>`: appended.
        let bare = Deck { token: token.clone(), html: b"<p>no body end</p>".to_vec() };
        let body = deck_response(Some(&bare), "GET", &index).body;
        assert_eq!(body, format!("<p>no body end</p>{helper}").into_bytes());

        // Anything else: 404, no deck bytes.
        let not_found = [
            (Some(&*deck), "GET", format!("/{old}/index.html")),
            (Some(&*deck), "GET", format!("/{token}/other.html")),
            (Some(&*deck), "GET", format!("/{token}/")),
            (Some(&*deck), "GET", format!("/{token}")),
            (Some(&*deck), "GET", format!("/{token}/index.html/")),
            (Some(&*deck), "GET", format!("/{token}/../{token}/index.html")),
            (Some(&*deck), "GET", format!("/../{token}/index.html")),
            (Some(&*deck), "GET", format!("/{}/index.html", token.to_uppercase())),
            (Some(&*deck), "GET", "/index.html".to_owned()),
            (Some(&*deck), "GET", String::new()),
            (Some(&*deck), "POST", index.clone()),
            (Some(&*deck), "HEAD", index.clone()),
            (Some(&*deck), "get", index.clone()),
            (None, "GET", index.clone()),
        ];
        for (deck, method, path) in not_found {
            let r = deck_response(deck, method, &path);
            assert_eq!(r.status, 404, "{method} {path}");
            assert!(index_of(&r.body, b"Slide").is_none(), "{method} {path}");
        }
    }

    #[test]
    fn deck_response_headers() {
        let deck = Deck { token: "0".repeat(32), html: b"<body></body>".to_vec() };
        let header = |r: &DeckResponse, name: &str| {
            let values: Vec<&String> =
                r.headers.iter().filter(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v).collect();
            assert!(values.len() <= 1, "{name} twice");
            values.first().map(|v| v.as_str().to_owned())
        };
        let csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; \
                   img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; \
                   frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts";
        let ok = deck_response(Some(&deck), "GET", &format!("/{}/index.html", deck.token));
        assert_eq!(header(&ok, "Content-Type").as_deref(), Some("text/html; charset=utf-8"));
        assert_eq!(header(&ok, "Content-Security-Policy").as_deref(), Some(csp));
        assert_eq!(DECK_CSP, csp);
        // A 404 carries the CSP too.
        let missing = deck_response(None, "GET", "/x/index.html");
        assert_eq!(header(&missing, "Content-Security-Policy").as_deref(), Some(csp));
    }

    /// The helper goes into the deck inside `<script>…</script>`: it must not end that element early.
    #[test]
    fn helper_fits_in_a_script_element() {
        assert!(!HELPER.is_empty());
        assert!(!HELPER.to_ascii_lowercase().contains("</script"));
        assert!(!HELPER.contains("<!--"));
    }

    /// The deck frame gets no commands: no capability names the deck's origin (`deck://localhost`,
    /// `http://deck.localhost`) or any remote URL. `allow-set-deck` is the page's own permission,
    /// for the main window's local origin.
    #[test]
    fn capabilities_never_mention_deck() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let mut files = 0;
        for entry in fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            files += 1;
            let text = fs::read_to_string(&path).unwrap().to_ascii_lowercase();
            let cap: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert!(cap.get("remote").is_none(), "{}: remote", path.display());
            let rest = text.replace("allow-set-deck", "").replace("set_deck", "");
            assert!(!rest.contains("deck"), "{} mentions deck", path.display());
        }
        assert!(files >= 3);
    }

    #[test]
    fn temp_names_are_unique() {
        assert_ne!(temp_name("a"), temp_name("a"));
        assert!(temp_name("a.notes.json").starts_with("a.notes.json."));
        assert!(temp_name("a").ends_with(".tmp"));
    }
}
