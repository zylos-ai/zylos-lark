import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'node:url';

import {
  syncCredentialsToLarkCli,
  normalizeLarkLang,
  getLarkCliConfigPath,
  getLarkCliKeychainDir,
} from '../hooks/post-install-shared.js';

// `lark-cli config init` must not wipe users that were
// logged in via `lark-cli auth login`.

const APP_ID = 'cli_test_app_1';
const SECRET = 'test-secret-value-0123456789abcdef';
const USER = { userOpenId: 'ou_alice', userName: 'Alice' };

let tmp;
let configPath;
let stateFile;
let keychainDir;
let calls;
let logs;
let origLog;
let origWarn;

// Model the three v1.0.81 writes, including cleanupOldConfig's keychain
// deletions. Keep unrelated files byte-for-byte when using named commands.
function fakeLarkCli(file, args, options) {
  calls.push({ file, args, input: options.input });
  const get = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const name = get('--name');
  const appId = get('--app-id');
  const adding = args[1] === 'profile';
  const before = fs.existsSync(configPath) && !options.ignoreConfig
    ? readConfig()
    : { apps: [] };
  const index = name ? before.apps.findIndex(app => app.name === name) : -1;
  const existing = index < 0 ? null : before.apps[index];
  const prior = name ? existing : before.apps[0];
  const app = {
    ...(name ? { ...existing, name } : {}),
    appId,
    appSecret: { source: 'keychain', id: `appsecret:${appId}` },
    brand: get('--brand'),
    lang: normalizeLarkLang(get('--lang')) || prior?.lang,
    users: existing?.appId === appId ? existing.users : [],
  };
  fs.mkdirSync(keychainDir, { recursive: true });
  const keyPath = path.join(keychainDir, 'master.key');
  // lark-cli getMasterKey: wrong-size key → "keychain is corrupted", not regenerated
  if (fs.existsSync(keyPath) && fs.statSync(keyPath).size !== 32) {
    throw new Error('keychain unavailable: keychain is corrupted');
  }
  if (!fs.existsSync(keyPath)) fs.writeFileSync(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
  if (adding && before.apps.some(app => app.appId === appId)) {
    throw new Error('app-id already used by another profile');
  }
  const replaced = name ? (existing ? [existing] : []) : before.apps;
  for (const old of replaced) {
    if (old.appId === appId) continue;
    const keys = [old.appSecret?.id, ...(old.users ?? []).map(user => `${old.appId}:${user.userOpenId}`)];
    for (const key of keys.filter(Boolean)) fs.rmSync(encPath(key), { force: true });
  }
  fs.writeFileSync(encPath(app.appSecret.id), Buffer.alloc(60, 1), { mode: 0o600 });
  if (!name) {
    writeConfig({ apps: [app] });
    return;
  }
  if (index < 0) before.apps.push(app);
  else before.apps[index] = app;
  if (args.includes('--use')) before.currentApp = name;
  writeConfig(before);
}

function encPath(key) {
  return path.join(keychainDir, key.replace(/[^a-zA-Z0-9._-]/g, '_') + '.enc');
}

function seedOtherApp(name = 'feishu', appId = 'cli_feishu') {
  const user = { userOpenId: `ou_${appId}` };
  const app = {
    ...(name ? { name } : {}),
    appId,
    appSecret: { source: 'keychain', id: `appsecret:${appId}` },
    brand: 'feishu',
    users: [user],
  };
  fs.mkdirSync(keychainDir, { recursive: true });
  for (const key of [app.appSecret.id, `${appId}:${user.userOpenId}`]) {
    fs.writeFileSync(encPath(key), Buffer.alloc(60, 2));
  }
  return app;
}

function assertOtherAppPreserved(app) {
  assert.deepEqual(readConfig().apps.find(candidate => candidate.appId === app.appId), app,
    `profile ${app.appId} must survive the sync`);
  for (const key of [app.appSecret.id, `${app.appId}:${app.users[0].userOpenId}`]) {
    assert.deepEqual(fs.readFileSync(encPath(key)), Buffer.alloc(60, 2),
      `keychain entry ${key} must stay byte-for-byte intact`);
  }
}

function failingLarkCli() {
  calls.push({ failed: true });
  throw new Error('lark-cli config init exited with status 1');
}

function writeConfig(cfg) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
}

function readConfig() {
  return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
}

function appEntry(overrides = {}) {
  return {
    appId: APP_ID,
    appSecret: { source: 'keychain', id: `appsecret:${APP_ID}` },
    brand: 'lark',
    lang: 'zh_cn',
    users: [USER],
    ...overrides,
  };
}

function sync(overrides = {}) {
  return syncCredentialsToLarkCli({
    appId: APP_ID,
    appSecret: SECRET,
    lang: 'zh',
    envFile: path.join(tmp, 'no-such.env'),
    execFile: fakeLarkCli,
    configPath,
    stateFile,
    keychainDir,
    env: {},
    ...overrides,
  });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-cli-sync-'));
  configPath = path.join(tmp, '.lark-cli', 'config.json');
  stateFile = path.join(tmp, 'components', 'lark', 'lark-cli-sync.json');
  keychainDir = path.join(tmp, '.local', 'share', 'lark-cli');
  calls = [];
  logs = [];
  origLog = console.log;
  origWarn = console.warn;
  console.log = (...a) => logs.push({ level: 'log', msg: a.join(' ') });
  console.warn = (...a) => logs.push({ level: 'warn', msg: a.join(' ') });
});

afterEach(() => {
  console.log = origLog;
  console.warn = origWarn;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const warnings = () => logs.filter((l) => l.level === 'warn').map((l) => l.msg);

describe('lark-cli credential sync: preserve logged-in users across config init', () => {
  it('fresh install (no config.json): runs init, writes 0600 state without the plain secret', () => {
    const res = sync();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, process.execPath);
    assert.deepEqual(calls[0].args, [
      fileURLToPath(new URL('../node_modules/@larksuite/cli/scripts/run.js', import.meta.url)),
      'config', 'init', '--app-id', APP_ID, '--app-secret-stdin', '--brand', 'lark', '--lang', 'zh',
    ]);
    assert.equal(calls[0].input, SECRET + '\n');
    assert.equal(res.initSkipped, false);
    assert.deepEqual(res.lostUsers, []);

    const stateRaw = fs.readFileSync(stateFile, 'utf-8');
    assert.ok(!stateRaw.includes(SECRET), 'state file must not contain the secret');
    const state = JSON.parse(stateRaw);
    assert.equal(state.appId, APP_ID);
    assert.match(state.salt, /^[0-9a-f]{32}$/);
    assert.match(state.secretHmac, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
  });

  it('upgrade from a version without state: runs init and restores same-appId users', () => {
    writeConfig({ apps: [appEntry({ defaultAs: 'user', strictMode: 'off' })], riskControl: false });
    const res = sync();
    assert.equal(calls.length, 1);
    assert.equal(res.restoredUsers, 1);
    assert.deepEqual(res.lostUsers, []);
    const cfg = readConfig();
    assert.deepEqual(cfg.apps[0].users, [USER]);
    assert.equal(cfg.apps[0].defaultAs, 'user');
    assert.equal(cfg.apps[0].strictMode, 'off');
    assert.equal(cfg.riskControl, false);
    assert.deepEqual(warnings(), []);
  });

  it('second run with nothing changed: skips config init and leaves config.json untouched', () => {
    writeConfig({ apps: [appEntry()] });
    sync();
    const before = fs.readFileSync(configPath, 'utf-8');
    const mtimeBefore = fs.statSync(configPath).mtimeMs;
    calls = [];
    const res = sync();
    assert.equal(calls.length, 0, 'config init must not run');
    assert.equal(res.initSkipped, true);
    assert.equal(fs.readFileSync(configPath, 'utf-8'), before);
    assert.equal(fs.statSync(configPath).mtimeMs, mtimeBefore);
  });

  it('accepts short and canonical lang forms as equal ("zh" vs stored "zh_cn")', () => {
    writeConfig({ apps: [appEntry()] });
    sync({ lang: 'zh' });
    calls = [];
    assert.equal(sync({ lang: 'zh_cn' }).initSkipped, true);
    assert.equal(calls.length, 0);
  });

  it('secret rotated in .env: re-runs init, keeps users, updates state', () => {
    writeConfig({ apps: [appEntry()] });
    sync();
    const oldState = fs.readFileSync(stateFile, 'utf-8');
    calls = [];
    const res = sync({ appSecret: 'rotated-secret-zzzzzzzzzzzzzzzzzz' });
    assert.equal(calls.length, 1);
    assert.equal(res.initSkipped, false);
    assert.deepEqual(readConfig().apps[0].users, [USER]);
    assert.notEqual(fs.readFileSync(stateFile, 'utf-8'), oldState);
    // and the new secret is now considered in sync
    calls = [];
    assert.equal(sync({ appSecret: 'rotated-secret-zzzzzzzzzzzzzzzzzz' }).initSkipped, true);
  });

  for (const [label, mutate, opts] of [
    ['lang changed', () => {}, { lang: 'en' }],
    ['brand differs', (c) => { c.apps[0].brand = 'feishu'; }, {}],
    ['secret stored inline instead of keychain', (c) => { c.apps[0].appSecret = 'plain'; }, {}],
    ['currentApp points elsewhere', (c) => { c.currentApp = 'cli_other'; }, {}],
  ]) {
    it(`${label}: re-runs init and preserves users`, () => {
      writeConfig({ apps: [appEntry()] });
      sync();
      const cfg = readConfig();
      mutate(cfg);
      writeConfig(cfg);
      calls = [];
      const res = sync(opts);
      assert.equal(calls.length, 1);
      assert.equal(res.initSkipped, false);
      assert.deepEqual(readConfig().apps[0].users, [USER]);
      assert.deepEqual(res.lostUsers, []);
    });
  }

  it('appId changed: never carries users over and warns about the lost identity', () => {
    writeConfig({ apps: [appEntry({ name: 'lark', appId: 'cli_old_app', appSecret: { source: 'keychain', id: 'appsecret:cli_old_app' } })] });
    const res = sync();
    assert.equal(calls.length, 1);
    assert.equal(res.restoredUsers, 0);
    assert.deepEqual(readConfig().apps[0].users, []);
    assert.equal(res.lostUsers.length, 1);
    assert.equal(res.lostUsers[0].userOpenId, 'ou_alice');
    const w = warnings();
    assert.equal(w.length, 1);
    assert.match(w[0], /ou_alice/);
    assert.match(w[0], /different app ID \(cli_old_app\)/);
  });

  it('adds Lark alongside Feishu and selects Lark', () => {
    const feishu = seedOtherApp();
    writeConfig({ apps: [feishu], currentApp: 'feishu' });
    assert.deepEqual(sync().lostUsers, []);
    assertOtherAppPreserved(feishu);
    assert.deepEqual(calls[0].args.slice(1, 5), ['profile', 'add', '--name', 'lark']);
    assert.equal(calls[0].args.at(-1), '--use');
    assert.equal(readConfig().apps[1].appId, APP_ID);
    assert.equal(readConfig().apps[1].name, 'lark');
    assert.equal(readConfig().currentApp, 'lark');
  });

  it('renames the matching unnamed entry in place before named init', () => {
    const feishu = seedOtherApp();
    const lark = appEntry();
    writeConfig({ apps: [feishu, lark] });
    const inspectRename = (file, args, options) => {
      assert.deepEqual(readConfig().apps, [feishu, { ...lark, name: 'lark' }]);
      fakeLarkCli(file, args, options);
    };
    assert.deepEqual(sync({ execFile: inspectRename }).lostUsers, []);
    assertOtherAppPreserved(feishu);
    assert.deepEqual(calls[0].args.slice(1, 5), ['config', 'init', '--name', 'lark']);
    assert.deepEqual(readConfig().apps, [feishu, { ...lark, name: 'lark' }]);
    assert.equal(readConfig().currentApp, 'lark');
  });

  it('updates the named Lark entry and keeps Feishu selected', () => {
    const feishu = seedOtherApp();
    const lark = appEntry({ name: 'lark' });
    writeConfig({ apps: [feishu, lark], currentApp: 'feishu' });
    assert.deepEqual(sync({ lang: 'en' }).lostUsers, []);
    assertOtherAppPreserved(feishu);
    assert.deepEqual(calls[0].args.slice(1, 5), ['config', 'init', '--name', 'lark']);
    assert.deepEqual(readConfig().apps, [feishu, { ...lark, lang: 'en_us' }]);
    assert.equal(readConfig().currentApp, 'feishu');
    assert.equal(sync({ lang: 'en' }).initSkipped, true);
    assert.equal(calls.length, 1);
  });

  it('keeps an unrelated unnamed app and Feishu when adding Lark', () => {
    const feishu = seedOtherApp();
    const unnamed = seedOtherApp(null, 'cli_unrelated');
    writeConfig({ apps: [unnamed, feishu] });
    sync();
    assertOtherAppPreserved(unnamed);
    assertOtherAppPreserved(feishu);
    assert.deepEqual(calls[0].args.slice(1, 5), ['profile', 'add', '--name', 'lark']);
    assert.deepEqual(readConfig().apps.slice(0, 2), [unnamed, feishu]);
    assert.equal(readConfig().apps[2].appId, APP_ID);
    assert.equal(readConfig().currentApp, 'lark');
  });

  it('skips sync when a differently named profile already uses the Lark App ID', () => {
    const feishu = seedOtherApp();
    const custom = seedOtherApp('mine', APP_ID);
    writeConfig({ apps: [feishu, custom], currentApp: 'mine' });
    const previous = fs.readFileSync(configPath);

    assert.deepEqual(sync(), { skipped: true, reason: 'app_id_in_use' });
    assert.deepEqual(calls, []);
    assert.deepEqual(fs.readFileSync(configPath), previous);
    assertOtherAppPreserved(feishu);
    assertOtherAppPreserved(custom);
    assert.equal(warnings().length, 1);
    assert.match(warnings()[0], /SKILL\.md/);
    assert.equal(fs.existsSync(stateFile), false);
  });

  it('repairs a stale currentApp in a shared configuration', () => {
    const feishu = seedOtherApp();
    const lark = appEntry({ name: 'lark' });
    writeConfig({ apps: [feishu, lark], currentApp: 'feishu' });
    sync();
    writeConfig({ apps: [feishu, lark], currentApp: 'missing' });
    sync();
    assert.equal(readConfig().currentApp, 'lark');
    assertOtherAppPreserved(feishu);
  });

  it('shared init reports users of the old Lark App ID when Lark changes App ID', () => {
    const feishu = seedOtherApp();
    const oldLark = appEntry({
      name: 'lark', appId: 'cli_old_lark',
      appSecret: { source: 'keychain', id: 'appsecret:cli_old_lark' },
    });
    writeConfig({ apps: [feishu, oldLark], currentApp: 'feishu' });
    const result = sync();
    assertOtherAppPreserved(feishu);
    assert.deepEqual(readConfig().apps[1].users, []);
    assert.deepEqual(result.lostUsers.map(user => user.userOpenId), [USER.userOpenId]);
    assert.equal(warnings().length, 1);
    assert.match(warnings()[0], /different app ID \(cli_old_lark\)/);
  });

  it('shared init restores a dropped Lark user even when the CLI probe fails', () => {
    const feishu = seedOtherApp();
    const lark = appEntry({ name: 'lark' });
    writeConfig({ apps: [feishu, lark] });
    const saveThenFail = (file, args, options) => {
      fakeLarkCli(file, args, options);
      const config = readConfig();
      config.apps[1].users = [];
      writeConfig(config);
      throw new Error('CLI probe failed');
    };
    assert.throws(() => sync({ execFile: saveThenFail }), /CLI probe failed/);
    assert.deepEqual(readConfig().apps[1].users, [USER]);
    assertOtherAppPreserved(feishu);
    assert.equal(fs.existsSync(stateFile), false);
  });

  it('warns when a same-appId user still disappears (restore impossible)', () => {
    writeConfig({ apps: [appEntry()] });
    // lark-cli drops the app entirely (simulated schema surprise)
    const weird = (file, args, options) => {
      calls.push({ args, input: options.input });
      writeConfig({ apps: [] });
    };
    const res = sync({ execFile: weird });
    assert.equal(res.lostUsers.length, 1);
    assert.ok(warnings().some((m) => /could not be restored/.test(m)));
  });

  it('corrupt config.json: runs init without throwing', () => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, '{not json');
    const res = sync({ execFile: (file, args, options) => fakeLarkCli(file, args, { ...options, ignoreConfig: true }) });
    assert.equal(calls.length, 1);
    assert.equal(res.initSkipped, false);
    assert.deepEqual(res.lostUsers, []);
  });

  it('config init failure: throws and does not record state', () => {
    writeConfig({ apps: [appEntry()] });
    assert.throws(() => sync({ execFile: failingLarkCli }), /exited with status 1/);
    assert.equal(fs.existsSync(stateFile), false);
    assert.deepEqual(readConfig().apps[0].users, [USER], 'config left as lark-cli left it');
  });

  it('config init saves config then fails its server probe: users restored, error rethrown', () => {
    writeConfig({ apps: [appEntry()] });
    const saveThenFail = (file, args, options) => {
      fakeLarkCli(file, args, options);
      throw new Error('Command failed: lark-cli config init (probe: network error)');
    };
    assert.throws(() => sync({ execFile: saveThenFail }), /probe: network error/);
    assert.deepEqual(readConfig().apps[0].users, [USER]);
    assert.equal(fs.existsSync(stateFile), false, 'state must not be recorded on failure');
  });

  it('restored config.json is written atomically and keeps mode 0600', () => {
    writeConfig({ apps: [appEntry()] });
    sync();
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    const leftovers = fs.readdirSync(path.dirname(configPath)).filter((f) => f.includes('.tmp.'));
    assert.deepEqual(leftovers, []);
  });

  it('tampered state (wrong secret hash) forces a re-init', () => {
    writeConfig({ apps: [appEntry()] });
    sync();
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    state.secretHmac = '0'.repeat(64);
    fs.writeFileSync(stateFile, JSON.stringify(state));
    calls = [];
    sync();
    assert.equal(calls.length, 1);
    assert.deepEqual(readConfig().apps[0].users, [USER]);
  });

  for (const [label, damage] of [
    ['encrypted secret file missing', () => fs.rmSync(path.join(keychainDir, `appsecret_${APP_ID}.enc`))],
    ['encrypted secret file truncated', () => fs.writeFileSync(path.join(keychainDir, `appsecret_${APP_ID}.enc`), '')],
    ['master.key missing', () => fs.rmSync(path.join(keychainDir, 'master.key'))],
  ]) {
    it(`${label}: falls back to config init (users preserved)`, () => {
      writeConfig({ apps: [appEntry()] });
      sync();
      damage();
      calls = [];
      const res = sync();
      assert.equal(calls.length, 1, 'config init must run to repair the secret store');
      assert.equal(res.initSkipped, false);
      assert.deepEqual(readConfig().apps[0].users, [USER]);
      calls = [];
      assert.equal(sync().initSkipped, true, 'repaired store allows skipping again');
    });
  }

  it('master.key corrupted (wrong size): runs config init, which fails like lark-cli does; users kept', () => {
    writeConfig({ apps: [appEntry()] });
    sync();
    fs.writeFileSync(path.join(keychainDir, 'master.key'), 'short');
    calls = [];
    assert.throws(() => sync(), /keychain is corrupted/);
    assert.equal(calls.length, 1, 'must not silently skip');
    assert.deepEqual(readConfig().apps[0].users, [USER]);
  });

  it('keychain cannot be inspected (non-Linux, keychainDir null): never skips', () => {
    writeConfig({ apps: [appEntry()] });
    sync({ keychainDir: null });
    calls = [];
    sync({ keychainDir: null });
    assert.equal(calls.length, 1);
    assert.deepEqual(readConfig().apps[0].users, [USER]);
  });

  it('ZYLOS_LARK_FORCE_CLI_INIT=1 forces config init even when unchanged, users preserved', () => {
    writeConfig({ apps: [appEntry()] });
    sync();
    calls = [];
    const res = sync({ env: { ZYLOS_LARK_FORCE_CLI_INIT: '1' } });
    assert.equal(calls.length, 1);
    assert.equal(res.initSkipped, false);
    assert.deepEqual(readConfig().apps[0].users, [USER]);
    assert.ok(logs.some((l) => /ZYLOS_LARK_FORCE_CLI_INIT=1 set; forcing/.test(l.msg)));
    calls = [];
    assert.equal(sync({ env: { ZYLOS_LARK_FORCE_CLI_INIT: '0' } }).initSkipped, true, 'only "1" forces');
  });

  it('deleting the sync state file forces config init, users preserved', () => {
    writeConfig({ apps: [appEntry()] });
    sync();
    fs.rmSync(stateFile);
    calls = [];
    sync();
    assert.equal(calls.length, 1);
    assert.deepEqual(readConfig().apps[0].users, [USER]);
  });

  it('skip message tells how to force a re-sync', () => {
    writeConfig({ apps: [appEntry()] });
    sync();
    logs = [];
    sync();
    assert.ok(logs.some((l) => l.msg.includes('ZYLOS_LARK_FORCE_CLI_INIT=1') && l.msg.includes(stateFile)));
  });

  it('never logs the secret', () => {
    writeConfig({ apps: [appEntry({ appId: 'cli_old_app' })] });
    sync();
    sync();
    for (const l of logs) assert.ok(!l.msg.includes(SECRET), `secret leaked in: ${l.msg}`);
  });

  it('missing credentials: unchanged behaviour (skipped, no init)', () => {
    const saved = { id: process.env.LARK_APP_ID, secret: process.env.LARK_APP_SECRET };
    delete process.env.LARK_APP_ID;
    delete process.env.LARK_APP_SECRET;
    try {
      const res = sync({ appId: undefined, appSecret: undefined });
      assert.deepEqual(res, { skipped: true, reason: 'credentials_missing' });
      assert.equal(calls.length, 0);
    } finally {
      if (saved.id !== undefined) process.env.LARK_APP_ID = saved.id;
      if (saved.secret !== undefined) process.env.LARK_APP_SECRET = saved.secret;
    }
  });
});

describe('lark-cli helpers', () => {
  it('normalizeLarkLang maps short codes, keeps canonical locales, rejects unknown', () => {
    assert.equal(normalizeLarkLang('zh'), 'zh_cn');
    assert.equal(normalizeLarkLang('en'), 'en_us');
    assert.equal(normalizeLarkLang('ja_jp'), 'ja_jp');
    assert.equal(normalizeLarkLang('xx'), null);
    assert.equal(normalizeLarkLang(''), null);
    assert.equal(normalizeLarkLang('constructor'), null);
  });

  it('getLarkCliKeychainDir mirrors lark-cli StorageDir on Linux', () => {
    assert.equal(getLarkCliKeychainDir({ HOME: '/h' }, 'linux'), '/h/.local/share/lark-cli');
    assert.equal(getLarkCliKeychainDir({ HOME: '/h', XDG_DATA_HOME: '/xdg' }, 'linux'), '/h/.local/share/lark-cli');
    assert.equal(getLarkCliKeychainDir({ HOME: '/h', LARKSUITE_CLI_DATA_DIR: '/d' }, 'linux'), '/d/lark-cli');
    assert.equal(getLarkCliKeychainDir({ HOME: '/h', LARKSUITE_CLI_DATA_DIR: 'rel' }, 'linux'), '/h/.local/share/lark-cli');
    assert.equal(getLarkCliKeychainDir({ HOME: '/h' }, 'darwin'), null);
    assert.equal(getLarkCliKeychainDir({ HOME: '/h' }, 'win32'), null);
  });

  it('getLarkCliConfigPath honours LARKSUITE_CLI_CONFIG_DIR', () => {
    assert.equal(getLarkCliConfigPath({ HOME: '/h' }), '/h/.lark-cli/config.json');
    assert.equal(
      getLarkCliConfigPath({ HOME: '/h', LARKSUITE_CLI_CONFIG_DIR: '/x' }),
      '/x/config.json'
    );
  });
});
