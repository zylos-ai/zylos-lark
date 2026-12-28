import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function runHook(t, command, hook = 'post-upgrade.js') {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-upgrade-version-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const bin = path.join(fixture, 'bin');
  const home = path.join(fixture, 'home');
  const zylos = path.join(fixture, 'zylos');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  fs.mkdirSync(zylos);
  if (command !== undefined) {
    fs.writeFileSync(path.join(bin, 'zylos'), '#!/bin/sh\n' + command + '\n', { mode: 0o700 });
  }

  fs.writeFileSync(path.join(bin, 'npm'), [
    '#!/bin/sh',
    'test "$*" = "install -g @larksuite/cli@1.0.81" || exit 2',
    'printf "%s\\n" "#!/bin/sh" "echo lark-cli version 1.0.81" > "${0%/*}/lark-cli"',
    '/bin/chmod +x "${0%/*}/lark-cli"',
  ].join('\n') + '\n', { mode: 0o700 });

  // Use the real hook and shell version probe, with a local CLI fixture.
  fs.cpSync(path.join(root, 'hooks'), path.join(fixture, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'src/lib'), { recursive: true });
  fs.copyFileSync(path.join(root, 'src/lib/config.js'), path.join(fixture, 'src/lib/config.js'));
  fs.copyFileSync(path.join(root, 'package.json'), path.join(fixture, 'package.json'));
  const cliDir = path.join(fixture, 'node_modules/@larksuite/cli/scripts');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.symlinkSync(path.join(root, 'node_modules/dotenv'), path.join(fixture, 'node_modules/dotenv'));
  fs.writeFileSync(path.join(cliDir, 'run.js'), 'console.log("lark-cli version 1.0.81");');
  return spawnSync(process.execPath, [path.join(fixture, 'hooks', hook)], {
    env: { HOME: home, ZYLOS_DIR: zylos, PATH: bin },
    encoding: 'utf8',
    timeout: 5000,
  });
}

test('upgrade skips the Core version gate if zylos is unavailable', t => {
  const result = runHook(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skipping Core version check/);
  assert.doesNotMatch(result.stdout, /global lark-cli/);
  assert.match(result.stdout, /\[post-upgrade\] Complete!/);
});

test('upgrade accepts a compatible installed Core', t => {
  const result = runHook(t, 'echo 1.1.5');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /skipping Core version check/);
});

for (const [name, command] of [
  ['minimum version', 'echo 0.5.0'],
  ['older version', 'echo 0.4.9'],
  ['empty version', 'exit 0'],
  ['unparsable version', 'echo invalid'],
  ['failed version command', 'exit 1'],
  ['existing command returning 127', 'exit 127'],
]) {
  test('upgrade rejects ' + name, t => {
    const result = runHook(t, command);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /requires zylos-core/);
    assert.doesNotMatch(result.stdout, /skipping Core version check/);
  });
}

test('first install uses the pinned global CLI when zylos exists but its version is unreadable', t => {
  const result = runHook(t, 'exit 1', 'post-install.js');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /installing global lark-cli 1\.0\.81/);
  assert.match(result.stdout, /global lark-cli now at 1\.0\.81/);
  assert.match(result.stdout, /\[post-install\] Complete!/);
});
