import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isSandboxHook } from '../hooks/post-install-shared.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const skipMessage = '[zylos-lark] Running in a sandbox: skipping lark-cli integration (see zylos-lark#140).';

function runHook(t, hook, { sandbox = false, rootAtZylos = false, failSync = false } = {}) {
  const fixture = mkdtempSync(path.join(tmpdir(), 'zylos-lark-hook-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  mkdirSync(path.join(fixture, 'src/lib'), { recursive: true });
  cpSync(path.join(repo, 'src/lib/config.js'), path.join(fixture, 'src/lib/config.js'));
  cpSync(path.join(repo, 'hooks'), path.join(fixture, 'hooks'), { recursive: true });
  cpSync(path.join(repo, 'package.json'), path.join(fixture, 'package.json'));
  symlinkSync(path.join(repo, 'node_modules'), path.join(fixture, 'node_modules'), 'dir');

  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';

    // Cache the config paths under the fixture before presenting the
    // requested environment to the hook. Never write to the real /zylos.
    await import('./src/lib/config.js');
    if (process.env.TEST_ROOT_AT_ZYLOS === '1') process.env.ZYLOS_DIR = '/zylos';

    const existsSync = fs.existsSync;
    let skillsInstalled = false;
    let binaryInstalled = false;
    fs.existsSync = file => {
      if (file === '/zylos/sock/host.sock') return process.env.TEST_SANDBOX === '1';
      if (skillsInstalled && typeof file === 'string' && file.endsWith('/SKILL.md')) return true;
      return existsSync(file);
    };

    const execFileSync = childProcess.execFileSync;
    childProcess.execSync = command => {
      if (command === 'zylos --version') {
        console.log('STEP core-version');
        return '1.3.1';
      }
      if (command === 'lark-cli --version') return binaryInstalled ? '1.0.81' : '1.0.0';
      if (command === 'command -v lark-cli') return '';
      if (command.startsWith('npm install -g @larksuite/cli@')) {
        console.log('STEP binary');
        binaryInstalled = true;
        return '';
      }
      if (command.startsWith('npx xc-skills@')) {
        console.log('STEP skills');
        skillsInstalled = true;
        return '';
      }
      console.log('STEP unexpected-command');
      throw new Error('Unexpected shell command: ' + command);
    };
    childProcess.execFileSync = (file, args) => {
      if (file !== 'lark-cli' || args[0] !== 'config' || args[1] !== 'init') {
        console.log('STEP unexpected-command');
        throw new Error('Unexpected executable: ' + file);
      }
      console.log('STEP credentials');
      if (process.env.TEST_FAIL_SYNC === '1') {
        execFileSync(process.execPath, ['-e', 'process.exit(23)']);
      }
    };
    syncBuiltinESMExports();
    await import('./hooks/' + process.env.TEST_HOOK + '.js');
  `], {
    cwd: fixture,
    timeout: 10000,
    encoding: 'utf8',
    env: {
      HOME: fixture,
      ZYLOS_DIR: path.join(fixture, 'instance'),
      LARK_APP_ID: 'cli_test_app',
      LARK_APP_SECRET: 'fixture-only',
      TEST_HOOK: hook,
      TEST_SANDBOX: sandbox ? '1' : '0',
      TEST_ROOT_AT_ZYLOS: rootAtZylos ? '1' : '0',
      TEST_FAIL_SYNC: failSync ? '1' : '0',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return {
    ...result,
    steps: Array.from(result.stdout.matchAll(/^STEP (.+)$/gm), match => match[1]),
  };
}

test('sandbox detection supports an explicit socket path', t => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'zylos-lark-socket-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  assert.equal(isSandboxHook(fixture), true);
  assert.equal(isSandboxHook(path.join(fixture, 'absent.sock')), false);
});

for (const hook of ['post-install', 'post-upgrade']) {
  test(`${hook} skips all lark-cli integration in the sandbox`, t => {
    const result = runHook(t, hook, { sandbox: true, rootAtZylos: true });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.steps, []);
    assert.ok(result.stdout.includes(skipMessage));
    assert.ok(result.stdout.includes(`[${hook}] Complete!`));
  });

  test(`${hook} runs host integration in order, including with ZYLOS_DIR=/zylos`, t => {
    for (const rootAtZylos of [false, true]) {
      const result = runHook(t, hook, { rootAtZylos });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.steps, ['binary', 'skills', 'credentials']);
      assert.ok(!result.stdout.includes(skipMessage));
    }
  });

  test(`${hook} exits nonzero when host credential sync fails`, t => {
    const result = runHook(t, hook, { failSync: true });
    assert.ok(result.status > 0, result.stderr);
    assert.deepEqual(result.steps, ['binary', 'skills', 'credentials']);
    assert.ok(!result.stdout.includes(`[${hook}] Complete!`));
  });
}
