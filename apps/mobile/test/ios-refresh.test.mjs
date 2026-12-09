// Inkslide mobile - checks of the iPad refresh agent's pure parts (scripts/ios-refresh.mjs):
// renewal decision, device reachability, dev-server detection, the launchd plist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agentPlist, attemptMessage, classifyFailure, DAILY_MS, deviceReachable, devServerRunning, INTERVAL_S, keepPendingAfterFailure, LABEL,
  mergeState, needsRenewal, pairedDevices, parseRunArgs, paths, RENEW_BEFORE_MS, udidFor, validProfile,
} from '../scripts/ios-refresh.mjs';

const H = 3600e3;
const dev = (id, tunnelState, pairingState = 'paired', platform = 'iOS') => ({
  identifier: id,
  deviceProperties: { name: 'iPad' },
  hardwareProperties: { platform, udid: `udid-${id}`, marketingName: 'iPad Air' },
  connectionProperties: { pairingState, tunnelState },
});
const list = (...devices) => ({ result: { devices } });

test('renews when the expiry is near or unknown, or the install is older than DAILY_MS', () => {
  const now = Date.parse('2026-11-24T00:00:00Z');
  const expires = now + 6 * 24 * H;
  assert.equal(DAILY_MS, 20 * H);
  assert.equal(needsRenewal({ expires, installed: now - H, now }), false);
  assert.equal(needsRenewal({ expires, installed: now - 21 * H, now }), true);
  assert.equal(needsRenewal({ expires: now + 24 * H, installed: now - H, now }), true);
  assert.equal(needsRenewal({ expires: now + RENEW_BEFORE_MS, installed: now - H, now }), true);
  assert.equal(needsRenewal({ expires: now - H, installed: now - H, now }), true);
  assert.equal(needsRenewal({ expires: NaN, installed: now - H, now }), true);
  assert.equal(needsRenewal({ expires, installed: undefined, now }), true);
  assert.equal(needsRenewal({ expires, installed: NaN, now }), true);
});

test('classifyFailure maps tool output to a short message', () => {
  assert.equal(classifyFailure('Error: kAMDMobileImageMounterDeviceLocked (0xE8000001)', 'install'), 'iPad locked');
  assert.equal(classifyFailure('the Device is Locked.', 'build'), 'iPad locked');
  assert.equal(classifyFailure('Team "X" has no devices from which to generate a provisioning profile', 'build'), 'signing failed: no device registered');
  assert.equal(classifyFailure('No profiles for \'a.b\' were found', 'build'), 'signing failed: no device registered');
  assert.equal(classifyFailure('Communication with Apple failed: offline', 'build'), 'signing failed: Apple unreachable');
  assert.equal(classifyFailure('something else', 'build'), 'build failed');
  assert.equal(classifyFailure('something else', 'install'), 'install failed');
});

test('keepPendingAfterFailure keeps the pending build only while the iPad is locked or out of reach', () => {
  assert.equal(keepPendingAfterFailure('iPad locked'), true);
  assert.equal(keepPendingAfterFailure('install failed', false), true);
  assert.equal(keepPendingAfterFailure('install failed'), false);
  assert.equal(keepPendingAfterFailure('install failed', true), false);
  assert.equal(keepPendingAfterFailure('signing failed: no device registered'), false);
  assert.equal(keepPendingAfterFailure('ENOENT: no such file'), false);
});

test('attemptMessage keeps the first non-empty line, at most 80 characters', () => {
  assert.equal(attemptMessage('install failed'), 'install failed');
  assert.equal(attemptMessage('Command failed: unzip\nerror: bad zip\n  at x'), 'Command failed: unzip');
  assert.equal(attemptMessage('\n  \nsecond line'), 'second line');
  assert.equal(attemptMessage('x'.repeat(200)).length, 80);
  assert.equal(attemptMessage(undefined), '');
});

test('mergeState keeps unknown keys and deletes keys patched to undefined', () => {
  assert.deepEqual(mergeState({ device: 'd', warned: 'w' }, { expires: 'e' }), { device: 'd', warned: 'w', expires: 'e' });
  assert.deepEqual(mergeState({ device: 'd', warned: 'w' }, { warned: undefined }), { device: 'd' });
});

test('udidFor returns the udid of the device by identifier or udid', () => {
  assert.equal(udidFor(list(dev('A', 'connected')), 'A'), 'udid-A');
  assert.equal(udidFor(list(dev('A', 'connected')), 'udid-A'), 'udid-A');
  assert.equal(udidFor(list(dev('A', 'connected')), 'B'), null);
  assert.equal(udidFor({}, 'A'), null);
});

test('validProfile needs an unexpired profile for the bundle id (any team) or a wildcard', () => {
  const now = Date.parse('2026-11-24T00:00:00Z');
  const id = 'io.github.ansgomez.inkslide';
  assert.equal(validProfile([{ appId: `TEAM.${id}`, expires: now + H }], id, now), true);
  assert.equal(validProfile([{ appId: `TEAM.${id}`, expires: now - H }], id, now), false);
  assert.equal(validProfile([{ appId: 'TEAM.io.github.other.app', expires: now + H }], id, now), false);
  assert.equal(validProfile([{ appId: '*', expires: now + H }], id, now), true);
  assert.equal(validProfile([], id, now), false);
});

test('a device is reachable when paired and its tunnel is not unavailable', () => {
  assert.equal(deviceReachable(list(dev('A', 'connected')), 'A'), true);
  assert.equal(deviceReachable(list(dev('A', 'disconnected')), 'A'), true); // reachable, tunnel not up yet
  assert.equal(deviceReachable(list(dev('A', 'unavailable')), 'A'), false);
  assert.equal(deviceReachable(list(dev('A', 'connected', 'unpaired')), 'A'), false);
  assert.equal(deviceReachable(list(dev('A', 'connected')), 'B'), false);
  assert.equal(deviceReachable(list(dev('A', 'connected')), 'udid-A'), true);
  assert.equal(deviceReachable({}, 'A'), false);
});

test('pairedDevices lists paired iOS devices only', () => {
  const l = pairedDevices(list(dev('A', 'unavailable'), dev('B', 'connected', 'unpaired'), dev('C', 'connected', 'paired', 'macOS')));
  assert.deepEqual(l, [{ id: 'A', name: 'iPad', model: 'iPad Air' }]);
});

test('detects a running tauri ios dev', () => {
  assert.equal(devServerRunning('node /x/node_modules/@tauri-apps/cli/tauri.js ios dev\n'), true);
  assert.equal(devServerRunning('/bin/sh -c tauri ios dev'), true);
  assert.equal(devServerRunning('node tauri.js ios build --export-method debugging'), false);
  assert.equal(devServerRunning('vim ios devlog.txt'), false);
});

test('paths stay under the given home', () => {
  const p = paths('/home/test');
  for (const v of Object.values(p)) assert.ok(v.startsWith('/home/test/Library/'), v);
  assert.ok(p.plist.endsWith(`LaunchAgents/${LABEL}.plist`));
});

test('the agent plist is valid, escaped, and runs `run` at background priority', () => {
  const s = agentPlist({ node: '/n/node', script: '/a & b/ios-refresh.mjs', pathEnv: '/n:/usr/bin', log: '/l/x.log' });
  assert.match(s, /<string>\/a &amp; b\/ios-refresh\.mjs<\/string><string>run<\/string><string>--trigger<\/string><string>agent<\/string>/);
  assert.match(s, new RegExp(`<integer>${INTERVAL_S}</integer>`));
  assert.match(s, /<key>ProcessType<\/key><string>Background<\/string>/);
  assert.match(s, /<key>CARGO_BUILD_JOBS<\/key><string>2<\/string>/);
  if (process.platform === 'darwin') {
    const dir = mkdtempSync(join(tmpdir(), 'inkslide-plist-'));
    try {
      const f = join(dir, 'agent.plist');
      writeFileSync(f, s);
      const r = spawnSync('plutil', ['-lint', f], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('parseRunArgs reads --force and --trigger (default and fallback: manual)', () => {
  assert.deepEqual(parseRunArgs(['--force', '--trigger', 'ipad']), { force: true, trigger: 'ipad' });
  assert.deepEqual(parseRunArgs(['--trigger', 'agent']), { force: false, trigger: 'agent' });
  assert.deepEqual(parseRunArgs(['--trigger', 'bogus']), { force: false, trigger: 'manual' });
  assert.deepEqual(parseRunArgs(['--trigger']), { force: false, trigger: 'manual' });
  assert.deepEqual(parseRunArgs([]), { force: false, trigger: 'manual' });
});
