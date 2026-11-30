import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Runs the real scripts/send.js in a child process against the fake Lark API
// in test/fixtures/fake-lark-api.mjs (no network) and checks that every
// success path ends stdout with the JSON message-id line, after the
// unchanged human-readable lines.

const here = path.dirname(fileURLToPath(import.meta.url));
const SEND_JS = path.join(here, '..', 'scripts', 'send.js');
const FAKE_API = pathToFileURL(path.join(here, 'fixtures', 'fake-lark-api.mjs')).href;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-send-id-test-'));
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
const imagePath = path.join(tmpRoot, 'pic.png');
const filePath = path.join(tmpRoot, 'doc.pdf');
fs.writeFileSync(imagePath, 'png');
fs.writeFileSync(filePath, 'pdf');

let homeCount = 0;
function runSend(endpoint, message, { scenario = '', root = '', useMarkdownCard = false } = {}) {
  const home = path.join(tmpRoot, `home${++homeCount}`);
  const dataDir = path.join(home, 'zylos', 'components', 'lark');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ enabled: true, message: { useMarkdownCard } }));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    LARK_APP_ID: 'cli_test',
    LARK_APP_SECRET: 'secret_test',
    FAKE_LARK_SCENARIO: scenario,
    FAKE_LARK_ROOT: root,
  };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', FAKE_API, SEND_JS, endpoint, message], { env, timeout: 20000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

// The SDK client logs `[info]: [ 'client ready' ]` to stdout when it is
// created (the fixture creates it up front); that line is not send.js output.
function lines(stdout) {
  return stdout.split('\n').filter((line) => line && !line.startsWith('[info]:'));
}

function resultLine(stdout) {
  const all = lines(stdout);
  return JSON.parse(all[all.length - 1]);
}

function assertSent(res, ids) {
  assert.equal(res.code, 0, res.stderr);
  const all = lines(res.stdout);
  assert.equal(all[all.length - 2], 'Message sent successfully');
  assert.deepEqual(resultLine(res.stdout), { ok: true, message_id: ids[0], message_ids: ids });
}

const longText = Array.from({ length: 30 }, (_, i) => `line ${i} ${'x'.repeat(90)}`).join('\n');

test('DM text: existing line kept, then one JSON line with the message id', async () => {
  const res = await runSend('oc_dm|type:p2p|msg:om_trigger', 'hello');
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(lines(res.stdout), [
    'Message sent successfully',
    '{"ok":true,"message_id":"om_create_1","message_ids":["om_create_1"]}',
  ]);
});

test('chunked DM text lists every chunk id; message_id is the first', async () => {
  const res = await runSend('oc_dm|type:p2p', longText);
  assertSent(res, ['om_create_1', 'om_create_2']);
  assert.ok(lines(res.stdout).includes('Sent 2 chunks'));
});

test('group @mention: first chunk replies, later chunks are base sends', async () => {
  const res = await runSend('oc_g|type:group|msg:om_trigger', longText);
  assertSent(res, ['om_reply_1', 'om_create_2']);
});

test('group reply failure falls back to a base send and reports its id', async () => {
  const res = await runSend('oc_g|type:group|msg:om_trigger', 'hi', { scenario: 'reply-fail' });
  assertSent(res, ['om_create_1']);
});

test('group reply that throws falls back to a base send and reports its id', async () => {
  const res = await runSend('oc_g|type:group|msg:om_trigger', 'hi', { scenario: 'reply-throw' });
  assertSent(res, ['om_create_1']);
});

test('markdown card: DM send and group reply report the card id', async () => {
  assertSent(await runSend('oc_dm|type:p2p', '**bold**', { useMarkdownCard: true }), ['om_create_1']);
  assertSent(await runSend('oc_g|type:group|msg:om_trigger', '**bold**', { useMarkdownCard: true }), ['om_reply_1']);
});

test('markdown card reply failure falls back to a card base send', async () => {
  const res = await runSend('oc_g|type:group|msg:om_trigger', '**bold**', { useMarkdownCard: true, scenario: 'reply-fail' });
  assertSent(res, ['om_create_1']);
});

test('card failure falls back to plain text and reports the text ids', async () => {
  const res = await runSend('oc_dm|type:p2p', `**bold**\n${longText}`, { useMarkdownCard: true, scenario: 'card-fail' });
  assertSent(res, ['om_create_1', 'om_create_2']);
});

for (const [kind, file] of [['image', imagePath], ['file', filePath]]) {
  test(`${kind}: DM base send reports the id`, async () => {
    assertSent(await runSend('oc_dm|type:p2p', `[MEDIA:${kind}]${file}`), ['om_create_1']);
  });

  test(`${kind}: group reply reports the id`, async () => {
    assertSent(await runSend('oc_g|type:group|msg:om_trigger', `[MEDIA:${kind}]${file}`), ['om_reply_1']);
  });

  test(`${kind}: failed parent reply falls back to the root reply`, async () => {
    const endpoint = 'oc_g|type:group|root:om_root|parent:om_parent|msg:om_m';
    assertSent(await runSend(endpoint, `[MEDIA:${kind}]${file}`, { scenario: 'reply-fail,root-ok', root: 'om_root' }), ['om_reply_1']);
    assertSent(await runSend(endpoint, `[MEDIA:${kind}]${file}`, { scenario: 'reply-throw,root-ok', root: 'om_root' }), ['om_reply_1']);
  });

  test(`${kind}: failed replies fall back to a base send`, async () => {
    const endpoint = 'oc_g|type:group|root:om_root|parent:om_parent|msg:om_m';
    assertSent(await runSend(endpoint, `[MEDIA:${kind}]${file}`, { scenario: 'reply-fail' }), ['om_create_1']);
  });
}

test('failure: exit 1 and no JSON line on stdout', async () => {
  const res = await runSend('oc_dm|type:p2p', 'hello', { scenario: 'create-fail' });
  assert.equal(res.code, 1);
  assert.ok(!res.stdout.includes('"ok"'), res.stdout);
  assert.match(res.stderr, /^Error: .*create failed/);
});

test('[SKIP] prints nothing', async () => {
  const res = await runSend('oc_dm|type:p2p|msg:om_trigger', '[SKIP]');
  assert.equal(res.code, 0);
  assert.deepEqual(lines(res.stdout), []);
});
