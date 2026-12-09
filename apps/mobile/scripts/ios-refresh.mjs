// Keep the iPad build signed (macOS): a launchd agent that rebuilds and
// reinstalls Inkslide on the iPad every day, well before its provisioning profile expires.
//   node scripts/ios-refresh.mjs install [--device <id>] | uninstall
//     | run [--force] [--trigger agent|ipad|manual] | status
// A free Apple ID signs for 7 days. `run` rebuilds when the last install is more than
// DAILY_MS old or the expiry is within RENEW_BEFORE_MS (--force skips this check);
// otherwise it only records `lastCheck`. When the iPad is reachable (USB or Wi-Fi) and
// no `tauri ios dev` runs, it first installs a pending IPA (built earlier, install
// failed) if its profile has more than a day left; if that install fails while the iPad
// is locked or out of reach, the IPA is kept for the next run, else it is dropped and the
// run goes on. Without a pending IPA (or after dropping it) it makes sure an unexpired
// provisioning profile exists (if not, an `xcodebuild -allowProvisioningUpdates` pass
// registers the iPad and creates one; that build fails later and its exit code is
// ignored), builds this working tree (`tauri ios build --export-method debugging`,
// retried once after a provisioning pass on a signing error), keeps the IPA as
// pending.ipa and installs it with devicectl. Reinstalling keeps the app's data (notes).
// state.json holds device, expires, installed, warned, lastCheck, lastAttempt
// ({at, trigger, result: ok|failed|skipped, message}), pending ({ipa, expires}) and
// runner ({node, script, path, env}), which other tools read to show the status and to
// start a run; it is written atomically. The agent runs `run --trigger agent` every 4 h
// and at login, at background priority with CARGO_BUILD_JOBS=2; it notifies on failure
// and when the app expires within a day while the iPad cannot be reached.
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LABEL = 'io.github.ansgomez.inkslide.ios-refresh';
/** The app's bundle id (src-tauri/tauri.conf.json `identifier`). */
export const BUNDLE_ID = 'io.github.ansgomez.inkslide';
/** What started a run (`run --trigger`). */
export const TRIGGERS = ['agent', 'ipad', 'manual'];
/** A pending IPA is installed only while its profile has more than this left. */
export const PENDING_MIN_MS = 24 * 3600e3;
/** Rebuild once the installed build expires within this time. */
export const RENEW_BEFORE_MS = 2 * 24 * 3600e3;
/** Warn (notification) when it expires within this time and the iPad is unreachable. */
export const WARN_BEFORE_MS = 24 * 3600e3;
/** How often launchd runs the check, in seconds. */
export const INTERVAL_S = 4 * 3600;

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const appleDir = join(appDir, 'src-tauri', 'gen', 'apple');
const buildDir = join(appleDir, 'build');
const profilesDir = (home = homedir()) => join(home, 'Library', 'Developer', 'Xcode', 'UserData', 'Provisioning Profiles');
/** The IPA `tauri ios build` exports: build/<arch>/Inkslide.ipa (build/Inkslide.ipa in older Tauri CLIs). */
const ipaPath = () => [join(buildDir, 'arm64', 'Inkslide.ipa'), join(buildDir, 'Inkslide.ipa')].find(existsSync)
  ?? join(buildDir, 'arm64', 'Inkslide.ipa');

/** Paths of the agent's files under a home directory. */
export const paths = (home = homedir()) => ({
  plist: join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`),
  stateDir: join(home, 'Library', 'Application Support', 'inkslide-ios-refresh'),
  state: join(home, 'Library', 'Application Support', 'inkslide-ios-refresh', 'state.json'),
  lock: join(home, 'Library', 'Application Support', 'inkslide-ios-refresh', 'run.lock'),
  pendingIpa: join(home, 'Library', 'Application Support', 'inkslide-ios-refresh', 'pending.ipa'),
  log: join(home, 'Library', 'Logs', 'inkslide-ios-refresh.log'),
});

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The launchd agent: `node <script> run --trigger agent` every INTERVAL_S and at load, at background priority. */
export function agentPlist({ node, script, pathEnv, log }) {
  const str = (s) => `<string>${xml(s)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(LABEL)}
  <key>ProgramArguments</key>
  <array>${str(node)}${str(script)}${str('run')}${str('--trigger')}${str('agent')}</array>
  <key>StartInterval</key><integer>${INTERVAL_S}</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key>${str('Background')}
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>${str(pathEnv)}
    <key>CARGO_BUILD_JOBS</key>${str('2')}
  </dict>
  <key>StandardOutPath</key>${str(log)}
  <key>StandardErrorPath</key>${str(log)}
</dict>
</plist>
`;
}

/** Rebuild at least this often (a day-old build is refreshed, so the app is always freshly signed). */
export const DAILY_MS = 20 * 3600e3;

/**
 * Whether to rebuild: the expiry (ms) is unknown or within RENEW_BEFORE_MS of `now`, or the
 * last install (ms) is unknown or older than DAILY_MS.
 */
export const needsRenewal = ({ expires, installed, now }) =>
  !Number.isFinite(expires) || expires - now <= RENEW_BEFORE_MS
  || !Number.isFinite(installed) || now - installed > DAILY_MS;

/** A short message for the failed `step` ('build' | 'install'), from the tool's raw output. */
export function classifyFailure(output, step) {
  const o = String(output ?? '');
  if (/kAMDMobileImageMounterDeviceLocked|device is locked/i.test(o)) return 'iPad locked';
  if (/has no devices|No profiles for/.test(o)) return 'signing failed: no device registered';
  if (/Communication with Apple failed/.test(o)) return 'signing failed: Apple unreachable';
  return `${step} failed`;
}

/**
 * Whether to keep a pending IPA after its install failed with `message` (from classifyFailure):
 * only while the iPad is locked or no longer `reachable`. Any other failure may last, so the
 * pending build is dropped and the run rebuilds.
 */
export const keepPendingAfterFailure = (message, reachable = true) => message === 'iPad locked' || !reachable;

/** The message recorded in lastAttempt: the first non-empty line, at most 80 characters. */
export const attemptMessage = (message) =>
  (String(message ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '').slice(0, 80);

/** Shallow merge that keeps unknown keys; a patch value of `undefined` deletes the key. */
export function mergeState(state, patch) {
  const out = { ...state, ...patch };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

/** The udid of the device whose identifier or udid is `id` in `devicectl list devices --json-output`. */
export const udidFor = (json, id) => {
  const d = json?.result?.devices?.find((x) => x.identifier === id || x.hardwareProperties?.udid === id);
  return d?.hardwareProperties?.udid ?? null;
};

/** Whether some unexpired profile ({appId, expires in ms}) covers `bundleId` (any team prefix) or is a wildcard. */
export const validProfile = (profiles, bundleId, now) =>
  profiles.some((p) => (p.appId === '*' || String(p.appId).endsWith(`.${bundleId}`)) && p.expires > now);

/** `run`'s options: `--force`, and `--trigger <agent|ipad|manual>` (unknown or missing: manual). */
export function parseRunArgs(argv) {
  const i = argv.indexOf('--trigger');
  const t = i >= 0 ? argv[i + 1] : undefined;
  return { force: argv.includes('--force'), trigger: TRIGGERS.includes(t) ? t : 'manual' };
}

/** Whether `devicectl list devices --json-output` reports the device paired and reachable. */
export function deviceReachable(json, id) {
  const d = json?.result?.devices?.find((x) => x.identifier === id || x.hardwareProperties?.udid === id);
  const c = d?.connectionProperties;
  return !!c && c.pairingState === 'paired' && !!c.tunnelState && c.tunnelState !== 'unavailable';
}

/** The paired iPads (and iPhones) in `devicectl list devices --json-output`. */
export const pairedDevices = (json) => (json?.result?.devices ?? [])
  .filter((x) => x.hardwareProperties?.platform === 'iOS' && x.connectionProperties?.pairingState === 'paired')
  .map((x) => ({ id: x.identifier, name: x.deviceProperties?.name ?? '?', model: x.hardwareProperties?.marketingName ?? '' }));

/** Whether a `ps -axo command` listing contains a running `tauri ios dev`. */
export const devServerRunning = (psOutput) => /\btauri(\.js)? ios dev\b/.test(psOutput);

// ---------------------------------------------------------------------------

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  return r;
}

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  process.stdout.write(line);
}

function notify(msg) {
  sh('osascript', ['-e', `display notification ${JSON.stringify(msg)} with title "Inkslide iPad build"`]);
}

function listDevices() {
  const dir = mkdtempSync(join(tmpdir(), 'inkslide-devices-'));
  try {
    const out = join(dir, 'devices.json');
    const r = sh('xcrun', ['devicectl', 'list', 'devices', '--json-output', out]);
    if (r.status !== 0 || !existsSync(out)) throw new Error(`devicectl list devices failed: ${r.stderr.trim()}`);
    return JSON.parse(readFileSync(out, 'utf8'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Expiry (ms) of the provisioning profile embedded in an unpacked .app. */
function profileExpiry(appPath) {
  const cms = sh('security', ['cms', '-D', '-i', join(appPath, 'embedded.mobileprovision')]);
  if (cms.status !== 0) throw new Error('could not read the provisioning profile');
  const r = sh('plutil', ['-extract', 'ExpirationDate', 'raw', '-'], { input: cms.stdout });
  const t = Date.parse(r.stdout.trim());
  if (r.status !== 0 || !Number.isFinite(t)) throw new Error('no ExpirationDate in the provisioning profile');
  return t;
}

/** Unpacks the IPA into a temp dir; returns the .app path and a cleanup function. */
function unpackIpa(ipa) {
  const dir = mkdtempSync(join(tmpdir(), 'inkslide-ipa-'));
  const r = sh('ditto', ['-x', '-k', ipa, dir]);
  if (r.status !== 0) { rmSync(dir, { recursive: true, force: true }); throw new Error(`could not unpack ${ipa}`); }
  const app = readdirSync(join(dir, 'Payload')).find((n) => n.endsWith('.app'));
  if (!app) { rmSync(dir, { recursive: true, force: true }); throw new Error('no .app in the IPA'); }
  return { app: join(dir, 'Payload', app), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const readState = (p) => { try { return JSON.parse(readFileSync(p.state, 'utf8')); } catch { return {}; } };
/** Writes state.json atomically (temp file, then rename): other tools read it at any time. */
const writeState = (p, s) => {
  mkdirSync(p.stateDir, { recursive: true });
  const tmp = `${p.state}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n');
  renameSync(tmp, p.state);
};

/** Expiry of the installed build: recorded by the last run, else that of the IPA last built. */
function installedExpiry(state) {
  if (Number.isFinite(Date.parse(state.expires))) return Date.parse(state.expires);
  if (!existsSync(ipaPath())) return NaN;
  const { app, cleanup } = unpackIpa(ipaPath());
  try { return profileExpiry(app); } finally { cleanup(); }
}

/** A lock file holding our pid; a lock of a process that is gone is taken over. */
function lock(p) {
  mkdirSync(p.stateDir, { recursive: true });
  for (let i = 0; i < 2; i++) {
    try { const fd = openSync(p.lock, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd); return true; } catch {
      const pid = Number(readFileSync(p.lock, 'utf8'));
      try { process.kill(pid, 0); return false; } catch { rmSync(p.lock, { force: true }); }
    }
  }
  return false;
}

/** The unexpired-or-not profiles Xcode keeps: [{ appId, expires (ms) }]; unreadable ones are skipped. */
function readProfiles() {
  const dir = profilesDir();
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.mobileprovision'))) {
    const cms = sh('security', ['cms', '-D', '-i', join(dir, f)]);
    if (cms.status !== 0) continue;
    const appId = sh('plutil', ['-extract', 'Entitlements.application-identifier', 'raw', '-'], { input: cms.stdout });
    const exp = sh('plutil', ['-extract', 'ExpirationDate', 'raw', '-'], { input: cms.stdout });
    const expires = Date.parse(exp.stdout.trim());
    if (appId.status === 0 && exp.status === 0 && Number.isFinite(expires)) out.push({ appId: appId.stdout.trim(), expires });
  }
  return out;
}

/**
 * Makes sure a profile for the app exists: unless one is valid (or `always`), runs an
 * `xcodebuild -allowProvisioningUpdates` build for the iPad, which registers it and creates
 * the profile. That build fails later (the Rust script phase needs the tauri CLI), so its
 * exit code is ignored and the profiles are checked again.
 */
function provisioningPass(devices, device, always = false) {
  if (!always && validProfile(readProfiles(), BUNDLE_ID, Date.now())) return;
  const udid = udidFor(devices, device);
  if (!udid) { log('provisioning pass skipped: no UDID for the device'); return; }
  log('provisioning pass (xcodebuild -allowProvisioningUpdates)');
  sh('xcodebuild', ['-workspace', 'inkslide.xcodeproj/project.xcworkspace', '-scheme', 'inkslide_iOS',
    '-configuration', 'release', '-allowProvisioningUpdates', '-destination', `id=${udid}`, 'build'],
  { cwd: appleDir, stdio: ['ignore', 'inherit', 'inherit'] });
  log(validProfile(readProfiles(), BUNDLE_ID, Date.now()) ? 'provisioning profile present' : 'still no valid provisioning profile');
}

/** `tauri ios build`, its output captured (for classifyFailure) and echoed to stdout (the log). */
function build() {
  const b = sh('pnpm', ['tauri', 'ios', 'build', '--export-method', 'debugging', '--ci'],
    { cwd: appDir, stdio: ['ignore', 'pipe', 'pipe'] });
  process.stdout.write(b.stdout ?? '');
  process.stdout.write(b.stderr ?? '');
  return { ok: b.status === 0, out: `${b.stdout ?? ''}\n${b.stderr ?? ''}` };
}

/** Installs the IPA on the device; returns { ok, out, expires (ms) }. */
function installIpa(ipa, device) {
  const { app, cleanup } = unpackIpa(ipa);
  try {
    const expires = profileExpiry(app);
    const i = sh('xcrun', ['devicectl', 'device', 'install', 'app', '--device', device, app], { stdio: ['ignore', 'pipe', 'pipe'] });
    process.stdout.write(i.stdout ?? '');
    process.stdout.write(i.stderr ?? '');
    return { ok: i.status === 0, out: `${i.stdout ?? ''}\n${i.stderr ?? ''}`, expires };
  } finally { cleanup(); }
}

/** PATH for runs started by other tools: ours, plus the dirs of the build tools, plus the agent's defaults. */
function runnerPath() {
  const tools = ['pnpm', 'cargo', 'xcrun'].map(which).filter(Boolean).map((w) => dirname(w));
  const dirs = [...(process.env.PATH ?? '').split(':').filter(Boolean), dirname(process.execPath), ...tools,
    '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return [...new Set(dirs)].join(':');
}

function run({ force, trigger }) {
  const p = paths();
  if (!lock(p)) { log('another run is in progress'); return 0; }
  let state = readState(p);
  const save = (patch) => { state = mergeState(state, patch); writeState(p, state); };
  const attempt = (result, message) =>
    save({ lastAttempt: { at: new Date().toISOString(), trigger, result, message: attemptMessage(message) } });
  /** Records a successful install of a build signed until `expires` (ms). */
  const installed = (expires) => {
    const next = new Date(expires).toISOString();
    save({ expires: next, installed: new Date().toISOString(), pending: undefined, warned: undefined });
    attempt('ok', 'installed');
    rmSync(p.pendingIpa, { force: true });
    log(`installed; signed until ${next}`);
  };
  try {
    save({
      lastCheck: new Date().toISOString(),
      runner: { node: process.execPath, script: fileURLToPath(import.meta.url), path: runnerPath(), env: { CARGO_BUILD_JOBS: '2' } },
    });
    if (!state.device) { log('no device recorded; run "install" first'); return 1; }
    const expires = installedExpiry(state);
    const now = Date.now();
    const left = Number.isFinite(expires) ? `${((expires - now) / 3600e3).toFixed(1)} h left` : 'expiry unknown';
    log(`run (trigger ${trigger}${force ? ', forced' : ''})`);
    if (!force && !needsRenewal({ expires, installed: Date.parse(state.installed), now })) { log(`fresh (${left})`); return 0; }
    if (devServerRunning(sh('ps', ['-axo', 'command']).stdout)) {
      log(`tauri ios dev is running; skipped (${left})`);
      attempt('skipped', 'tauri ios dev is running');
      return 0;
    }
    const devices = listDevices();
    if (!deviceReachable(devices, state.device)) {
      log(`iPad not reachable (${left})`);
      attempt('skipped', 'iPad not reachable');
      const key = Number.isFinite(expires) ? new Date(expires).toISOString() : null;
      if (key && expires - now <= WARN_BEFORE_MS && state.warned !== key) {
        notify(`The app expires ${expires > now ? 'within a day' : 'now'}: unlock the iPad on the Mac's Wi-Fi or plug it in.`);
        save({ warned: key });
      }
      return 0;
    }

    // A build whose install failed earlier: install it while its profile has more than a day left.
    // If that fails while the iPad is locked or gone, keep it for the next run; after any other
    // failure, drop it and rebuild now.
    const pending = state.pending;
    if (pending && existsSync(pending.ipa) && Date.parse(pending.expires) - now > PENDING_MIN_MS) {
      log(`installing the pending build (signed until ${pending.expires})`);
      let r;
      try { r = installIpa(pending.ipa, state.device); } catch (e) { r = { ok: false, msg: e.message }; }
      if (r.ok) { installed(r.expires); return 0; }
      const msg = r.msg ?? classifyFailure(r.out, 'install');
      attempt('failed', msg);
      if (keepPendingAfterFailure(msg, deviceReachable(listDevices(), state.device))) {
        notify('Installing on the iPad failed; see the log.');
        log(`install failed: ${attemptMessage(msg)}; the build is kept for the next run`);
        return 1;
      }
      log(`install of the pending build failed: ${attemptMessage(msg)}; dropping it and rebuilding`);
      save({ pending: undefined });
      rmSync(p.pendingIpa, { force: true });
    } else if (pending) {
      save({ pending: undefined });
    }

    provisioningPass(devices, state.device);
    log(`building (${left})`);
    let b = build();
    if (!b.ok && /has no devices|No profiles for/.test(b.out)) {
      log('signing failed; provisioning pass and one retry');
      provisioningPass(devices, state.device, true);
      b = build();
    }
    if (!b.ok) {
      const msg = classifyFailure(b.out, 'build');
      attempt('failed', msg);
      notify('The build failed; see ~/Library/Logs/inkslide-ios-refresh.log.');
      log(`build failed: ${msg}`);
      return 1;
    }

    copyFileSync(ipaPath(), p.pendingIpa);
    const { app, cleanup } = unpackIpa(p.pendingIpa);
    let pendingExpires;
    try { pendingExpires = profileExpiry(app); } finally { cleanup(); }
    save({ pending: { ipa: p.pendingIpa, expires: new Date(pendingExpires).toISOString() } });
    const r = installIpa(p.pendingIpa, state.device);
    if (r.ok) { installed(r.expires); return 0; }
    const msg = classifyFailure(r.out, 'install');
    attempt('failed', msg);
    notify('Installing on the iPad failed; see the log.');
    log(`install failed: ${msg}; the build is kept for the next run`);
    return 1;
  } catch (e) {
    log(`error: ${e.message}`);
    try { attempt('failed', e.message); } catch { /* the state dir is not writable */ }
    notify(`Refresh failed: ${e.message}`);
    return 1;
  } finally { rmSync(p.lock, { force: true }); }
}

function which(cmd) {
  const r = sh('/usr/bin/which', [cmd]);
  return r.status === 0 ? r.stdout.trim() : null;
}

function install(deviceArg) {
  const p = paths();
  let device = deviceArg;
  if (!device) {
    const list = pairedDevices(listDevices());
    if (list.length !== 1) {
      console.error(list.length ? `several devices; pick one with --device:\n${list.map((d) => `  ${d.id}  ${d.name} ${d.model}`).join('\n')}`
        : 'no paired iPad; connect it once over USB and trust this Mac');
      return 1;
    }
    device = list[0].id;
  }
  const tools = ['pnpm', 'cargo', 'xcrun'].map((c) => [c, which(c)]);
  const missing = tools.filter(([, w]) => !w).map(([c]) => c);
  if (missing.length) { console.error(`not on the PATH: ${missing.join(', ')}`); return 1; }
  const dirs = [dirname(process.execPath), ...tools.map(([, w]) => dirname(w)), '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const pathEnv = [...new Set(dirs)].join(':');
  writeState(p, { ...readState(p), device });
  mkdirSync(dirname(p.plist), { recursive: true });
  mkdirSync(dirname(p.log), { recursive: true });
  writeFileSync(p.plist, agentPlist({ node: process.execPath, script: fileURLToPath(import.meta.url), pathEnv, log: p.log }));
  const domain = `gui/${process.getuid()}`;
  sh('launchctl', ['bootout', `${domain}/${LABEL}`]);
  const r = sh('launchctl', ['bootstrap', domain, p.plist]);
  if (r.status !== 0) { console.error(`launchctl bootstrap failed: ${r.stderr.trim()}`); return 1; }
  console.log(`installed ${p.plist}\ndevice ${device}; checks every ${INTERVAL_S / 3600} h; log ${p.log}`);
  return 0;
}

function uninstall() {
  const p = paths();
  sh('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`]);
  rmSync(p.plist, { force: true });
  console.log(`removed ${p.plist} (state kept in ${p.stateDir})`);
  return 0;
}

function status() {
  const p = paths();
  const state = readState(p);
  const loaded = sh('launchctl', ['print', `gui/${process.getuid()}/${LABEL}`]).status === 0;
  let expires = NaN;
  try { expires = installedExpiry(state); } catch { /* shown as unknown */ }
  console.log([
    `agent: ${loaded ? 'loaded' : 'not loaded'} (${p.plist})`,
    `device: ${state.device ?? 'none'}`,
    `signed until: ${Number.isFinite(expires) ? new Date(expires).toISOString() : 'unknown'}`,
    `last install: ${state.installed ?? 'none by this agent'}`,
    `log: ${p.log}`,
  ].join('\n'));
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.platform !== 'darwin') { console.error('ios-refresh runs on macOS only'); process.exit(1); }
  const [cmd, ...rest] = process.argv.slice(2);
  const opt = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  const code = cmd === 'install' ? install(opt('--device'))
    : cmd === 'uninstall' ? uninstall()
    : cmd === 'run' ? run(parseRunArgs(rest))
    : cmd === 'status' ? status()
    : (console.error('usage: ios-refresh.mjs install [--device <id>] | uninstall | run [--force] [--trigger agent|ipad|manual] | status'), 1);
  process.exit(code);
}
