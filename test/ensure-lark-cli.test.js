import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = promisify(execFile);
const linuxTest = process.platform === 'linux' ? test : test.skip;
const shared = new URL('../hooks/post-install-shared.js', import.meta.url).href;
const component = 'lark';
const appId = 'fixture-component';
const other = { name: 'feishu', appId: 'fixture-other', users: [{ userOpenId: 'fixture-user' }] };
const prefix = component.toUpperCase();

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-cli-startup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const configDir = path.join(home, '.lark-cli');
  const keychainDir = path.join(home, '.local/share/lark-cli');
  const configFile = path.join(configDir, 'config.json');
  const env = { HOME: home, ZYLOS_DIR: root, CONFIG_FILE: configFile, PATH: '/usr/bin:/bin' };
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(keychainDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'components', component), { recursive: true });
  const seed = apps => fs.writeFileSync(configFile, JSON.stringify({ apps }));
  const read = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const seedKeychain = id => {
    fs.writeFileSync(path.join(keychainDir, 'master.key'), Buffer.alloc(32));
    fs.writeFileSync(path.join(keychainDir, `appsecret_${id}.enc`), Buffer.alloc(28));
  };
  const releaseFile = path.join(root, 'release-startup');
  const code = (options = {}) => `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { ensureLarkCliConfigured, syncCredentialsToLarkCli } from ${JSON.stringify(shared)};
    const appId = process.env.EXPECT_ID;
    const brand = process.env.EXPECT_BRAND;
    const options = ${JSON.stringify(options)};
    let calls = 0;
    function runCli(command, args, flags) {
      calls++;
      assert.equal(command, '/usr/bin/timeout');
      assert.equal(flags.input, 'fixture-secret\\n');
      assert.equal(args.includes('fixture-secret'), false);
      if (options.waitForRelease) {
        console.log('STARTUP LOCKED');
        const deadline = Date.now() + 4000;
        while (!fs.existsSync(${JSON.stringify(releaseFile)})) {
          assert.ok(Date.now() < deadline, 'test must release startup');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      if (options.delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, options.delay);
      if (options.failure) throw new Error('untrusted child output');
      if (options.timeoutMs) return execFileSync(command, [...args.slice(0, 2), '/bin/sleep', '5'], flags);
      const file = process.env.CONFIG_FILE;
      let config = { apps: [] };
      if (fs.existsSync(file)) config = JSON.parse(fs.readFileSync(file, 'utf8'));
      const name = args.includes('--name') ? args[args.indexOf('--name') + 1] : undefined;
      const commandArgs = args.slice(4, 6);
      if (commandArgs[0] === 'config' && name === undefined) config.apps = [];
      const index = name ? config.apps.findIndex(app => app.name === name) : -1;
      const app = { name, appId, brand };
      if (index < 0) config.apps.push(app);
      else config.apps[index] = { ...config.apps[index], ...app };
      if (args.includes('--use')) config.currentApp = name;
      fs.writeFileSync(file, JSON.stringify(config));
      fs.writeFileSync(process.env.KEYCHAIN_DIR + '/master.key', Buffer.alloc(32));
      fs.writeFileSync(process.env.KEYCHAIN_DIR + '/appsecret_' + appId + '.enc', Buffer.alloc(28));
      process.stdout.write('COMMAND ' + JSON.stringify(args.slice(4)) + '\\n');
    }
    if (options.hook) {
      console.log('HOOK READY');
      syncCredentialsToLarkCli({ execFile: (file, args, flags) => {
        runCli('/usr/bin/timeout', ['--signal=KILL', '5s', file, ...args], flags);
      } });
    } else {
      console.log('RESULT ' + ensureLarkCliConfigured({ execFile: runCli, timeoutMs: options.timeoutMs, platform: options.platform }));
    }
    console.log('CALLS ' + calls);
  `;
  const call = async ({ id = appId, brand = component, credentials = true, ...options } = {}) => {
    const input = { ...env, EXPECT_ID: id, EXPECT_BRAND: brand, KEYCHAIN_DIR: keychainDir };
    if (credentials) {
      input[prefix + '_APP_ID'] = id;
      input[prefix + '_APP_SECRET'] = 'fixture-secret';
    }
    const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', code(options)], {
      env: input, timeout: 5_000,
    });
    const readLine = label => stdout.split('\n').find(line => line.startsWith(label))?.slice(label.length);
    return { result: readLine('RESULT '), calls: Number(readLine('CALLS ')), args: JSON.parse(readLine('COMMAND ') ?? 'null'), stderr };
  };
  const start = options => spawn(process.execPath, ['--input-type=module', '-e', code(options)], {
    env: {
      ...env, EXPECT_ID: appId, EXPECT_BRAND: component, KEYCHAIN_DIR: keychainDir,
      LARK_APP_ID: appId, LARK_APP_SECRET: 'fixture-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const release = () => fs.writeFileSync(releaseFile, '');
  return { call, start, release, configDir, configFile, read, seed, seedKeychain };
}

// Protect the configured app and its user sessions even without a sync marker.
linuxTest('startup leaves an existing matching configuration byte-for-byte intact', async t => {
  const f = fixture(t);
  f.seed([other, { name: undefined, appId, users: [{ userOpenId: 'local-user' }] }]);
  f.seedKeychain(appId);
  const previous = fs.readFileSync(f.configFile, 'utf8');
  const result = await f.call();
  assert.equal(result.result, 'present');
  assert.equal(result.calls, 0);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), previous);
});

// Catch destructive unnamed init when a different profile already exists.
linuxTest('initialization preserves the other profile and the second startup skips the CLI', async t => {
  const f = fixture(t);
  f.seed([other]);
  const first = await f.call();
  assert.equal(first.result, 'filled');
  assert.deepEqual(first.args.slice(0, 4), ['profile', 'add', '--name', 'lark']);
  assert.deepEqual(f.read().apps[0], other);
  assert.equal(first.args.at(-1), '--use');
  assert.equal(f.read().currentApp, 'lark');
  const previous = fs.readFileSync(f.configFile, 'utf8');
  const second = await f.call();
  assert.equal(second.result, 'present');
  assert.equal(second.calls, 0);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), previous);
});

// A completely empty HOME uses the existing unnamed initialization.
linuxTest('an empty Lark configuration uses the existing sync', async t => {
  const f = fixture(t);
  const result = await f.call();
  assert.equal(result.result, 'filled');
  assert.deepEqual(result.args.slice(0, 2), ['config', 'init']);
  assert.equal(result.args.includes('--name'), false);
  assert.equal(f.read().apps[0].appId, appId);
});

// An intact keychain for the requested app isolates the App ID check.
linuxTest('a different app ID warns even when the requested app has a keychain', async t => {
  const f = fixture(t);
  f.seed([{ name: component, appId }]);
  f.seedKeychain('different-app');
  const previous = fs.readFileSync(f.configFile, 'utf8');
  const result = await f.call({ id: 'different-app' });
  assert.equal(result.result, 'warned');
  assert.equal(result.calls, 0);
  assert.match(result.stderr, /SKILL.md/);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), previous);
});

// A matching App ID must not mask missing keychain files.
linuxTest('missing keychain files warn without rewriting the matching profile', async t => {
  const f = fixture(t);
  f.seed([{ name: component, appId }]);
  const previous = fs.readFileSync(f.configFile, 'utf8');
  const result = await f.call();
  assert.equal(result.result, 'warned');
  assert.equal(result.calls, 0);
  assert.match(result.stderr, /missing keychain files/);
  assert.match(result.stderr, /SKILL.md/);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), previous);
});

// Catch a named init overwriting an app secret shared by another profile.
linuxTest('a missing profile cannot overwrite the keychain entry used by another profile', async t => {
  const f = fixture(t);
  f.seed([{ ...other, appId }]);
  const previous = fs.readFileSync(f.configFile, 'utf8');
  const result = await f.call();
  assert.equal(result.result, 'warned');
  assert.equal(result.calls, 0);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), previous);
});

// Catch treating unreadable configuration as a fresh installation.
linuxTest('invalid configuration and missing credentials cause no CLI writes', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.configFile, '{');
  const missing = await f.call({ credentials: false });
  assert.equal(missing.result, 'skipped');
  assert.equal(missing.calls, 0);
  const invalid = await f.call();
  assert.equal(invalid.result, 'warned');
  assert.equal(invalid.calls, 0);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), '{');
});

// Catch duplicate writes after two helpers see a missing profile.
linuxTest('concurrent startup helpers recheck the shared configuration under the lock', async t => {
  const f = fixture(t);
  f.seed([other]);
  const results = await Promise.all([f.call({ delay: 150 }), f.call({ delay: 150 })]);
  assert.deepEqual(results.map(result => result.result).sort(), ['filled', 'present']);
  assert.deepEqual(results.map(result => result.calls).sort(), [0, 1]);
  assert.deepEqual(f.read().apps[0], other);
  assert.equal(f.read().apps.length, 2);
});

linuxTest('startup fills Lark alongside an unrelated unnamed profile', async t => {
  const f = fixture(t);
  const unnamed = { appId: 'fixture-unrelated' };
  f.seed([unnamed, other]);
  const result = await f.call();
  assert.equal(result.result, 'filled');
  assert.deepEqual(result.args.slice(0, 4), ['profile', 'add', '--name', 'lark']);
  assert.deepEqual(f.read().apps.slice(0, 2), [unnamed, other]);
  assert.equal(f.read().currentApp, 'lark');
});

linuxTest('hook waits for startup and rechecks the configuration after acquiring the lock', { timeout: 6000 }, async t => {
  const f = fixture(t);
  f.seed([other]);
  function start(options) {
    const child = f.start(options);
    const result = { output: '', errors: '', closed: once(child, 'close') };
    t.after(async () => {
      child.kill();
      await result.closed;
    });
    child.stdout.on('data', chunk => { result.output += chunk; });
    child.stderr.on('data', chunk => { result.errors += chunk; });
    result.ready = once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) });
    return result;
  }

  const startup = start({ waitForRelease: true });
  assert.match((await startup.ready)[0].toString(), /STARTUP LOCKED/);
  const hook = start({ hook: true });
  try {
    assert.match((await hook.ready)[0].toString(), /HOOK READY/);
    await delay(150);
    assert.deepEqual(f.read().apps, [other]);
    assert.doesNotMatch(hook.output, /COMMAND /);
  } finally {
    f.release();
  }

  assert.deepEqual(await startup.closed, [0, null], startup.errors);
  assert.match(startup.output, /RESULT filled/);
  assert.deepEqual(await hook.closed, [0, null], hook.errors);
  assert.match(hook.output, /COMMAND \["config","init","--name","lark",/);
  assert.deepEqual(f.read().apps, [other, { name: 'lark', appId, brand: component, users: [] }]);
});

// Catch use of Linux tools or keychain warnings on an unsupported platform.
test('non-Linux skips without running commands or logging a warning', async t => {
  const f = fixture(t);
  const result = await f.call({ platform: 'darwin' });
  assert.equal(result.result, 'skipped');
  assert.equal(result.calls, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(fs.readdirSync(f.configDir), []);
});

// Catch lock state that survives the process which owns it.
linuxTest('setup can acquire the directory lock after its previous owner is killed', { timeout: 5000 }, async t => {
  const f = fixture(t);
  // --no-fork makes the Node child itself own the file descriptor.
  const holder = spawn('/usr/bin/flock', ['--exclusive', '--no-fork', f.configDir, process.execPath, '-e',
    "console.log('locked'); setInterval(() => {}, 1000);"], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(holder, 'exit');
  try {
    const signal = AbortSignal.timeout(2000);
    const [ready] = await once(holder.stdout, 'data', { signal });
    assert.equal(ready.toString().trim(), 'locked');
    const blocked = await f.call({ timeoutMs: 100 });
    assert.equal(blocked.result, 'warned');
    assert.equal(blocked.calls, 0);
  } finally {
    holder.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
  }
  assert.equal((await f.call()).result, 'filled');
});

// Catch swallowed child failure or a timed-out command leaving the lock behind.
linuxTest('CLI failure and timeout warn and release the lock', async t => {
  const f = fixture(t);
  for (const options of [{ failure: true }, { timeoutMs: 200 }]) {
    const result = await f.call(options);
    assert.equal(result.result, 'warned');
    assert.equal(result.calls, 1);
    assert.doesNotMatch(result.stderr, /untrusted child output/);
  }
  assert.equal((await f.call()).result, 'filled');
});
