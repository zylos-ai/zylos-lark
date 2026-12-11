import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseDeliveryPacket } from '../src/lib/outbound-attachments.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-outbound-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const fixturePath = path.join(home, 'attachment');
fs.writeFileSync(fixturePath, 'fixture bytes');
const file = { kind: 'file', path: fixturePath, name: 'report.txt' };
const image = { kind: 'image', path: fixturePath, name: 'chart.png' };
const packet = {
  version: 1, c4_id: '9223372036854775807', channel: 'lark', endpoint_id: 'oc_fixture|type:p2p',
  session_group: 'lark:dm-oc_fixture', content: '',
};

function run({ args = [], mode, ...overrides } = {}) {
  const result = spawnSync(process.execPath, [
    '--import', fileURLToPath(new URL('./fixtures/outbound-lark-api.js', import.meta.url)),
    fileURLToPath(new URL('../scripts/send.js', import.meta.url)), ...args,
  ], {
    input: JSON.stringify({ ...packet, ...overrides }),
    encoding: 'utf8', timeout: 15000,
    env: { PATH: process.env.PATH, HOME: home, LARK_APP_ID: 'fixture', LARK_APP_SECRET: 'fixture', TEST_SEND_MODE: mode ?? '' },
  });
  assert.ifError(result.error);
  const events = result.stdout.split('\n').filter(line => line.startsWith('capture ')).map(line => JSON.parse(line.slice(8)));
  return { ...result, events };
}

test('accepts ten attachments and rejects malformed stdin packets', () => {
  assert.equal(parseDeliveryPacket(JSON.stringify({ ...packet, attachments: Array(10).fill(file) })).attachments.length, 10);
  for (const variant of [{ attachments: [] }, { attachments: Array(11).fill(file) }, { version: 2 },
    { c4_id: '9223372036854775808' }, { attachments: [{ ...file, path: 'relative' }] },
    { attachments: [{ ...file, name: '../report.txt' }] }]) {
    assert.throws(() => parseDeliveryPacket(JSON.stringify({ ...packet, ...variant })), /Invalid C4/);
  }
});

test('plain and Markdown captions arrive with the image in one message', () => {
  const post = run({ content: 'Caption', attachments: [image] });
  assert.equal(post.status, 0, post.stderr);
  assert.deepEqual(post.events.map(event => event.method), ['uploadImage', 'send']);
  assert.deepEqual(post.events[1].content.en_us.content, [[{ tag: 'text', text: 'Caption' }], [{ tag: 'img', image_key: 'img_fixture' }]]);
  const card = run({ content: '**Caption**', attachments: [image] });
  assert.equal(card.status, 0, card.stderr);
  assert.deepEqual(card.events.map(event => event.method), ['uploadImage', 'send']);
  assert.equal(card.events[1].msg_type, 'interactive');
  assert.deepEqual(card.events[1].content.body.elements.map(element => element.tag), ['markdown', 'img']);
});

test('an image-only packet sends one post without an empty text element', () => {
  const result = run({ attachments: [image] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events.map(event => event.method), ['uploadImage', 'send']);
  assert.equal(result.events[1].msg_type, 'post');
  assert.deepEqual(result.events[1].content.en_us.content, [[{ tag: 'img', image_key: 'img_fixture' }]]);
});

test('a rejected Markdown card falls back to a post with the same image in the topic', () => {
  const result = run({ content: '**Caption**', attachments: [image], mode: 'card_rejected',
    endpoint_id: 'oc_fixture|type:group|root:om_root|thread:omt_fixture' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events.map(event => [event.method, event.msg_type, event.reply_in_thread]), [
    ['uploadImage', undefined, undefined], ['reply', 'interactive', true], ['reply', 'post', true],
  ]);
  assert.deepEqual(result.events[2].content.en_us.content,
    [[{ tag: 'text', text: '**Caption**' }], [{ tag: 'img', image_key: 'img_fixture' }]]);
});

test('an ambiguous Markdown card transport error stops without a fallback send', () => {
  const result = run({ content: '**Caption**', attachments: [image], mode: 'card_transport_error' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /connection lost/);
  assert.deepEqual(result.events.map(event => event.method), ['uploadImage', 'send']);
});

test('an HTTP 400 card rejection falls back to a post with the same image', () => {
  const result = run({ content: '**Caption**', attachments: [image], mode: 'http_400' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events.map(event => [event.method, event.msg_type]), [
    ['uploadImage', undefined], ['send', 'interactive'], ['send', 'post'],
  ]);
  assert.deepEqual(result.events[2].content.en_us.content,
    [[{ tag: 'text', text: '**Caption**' }], [{ tag: 'img', image_key: 'img_fixture' }]]);
});

test('an HTTP 400 parent rejection falls back to the topic root', () => {
  const result = run({
    endpoint_id: 'oc_fixture|type:group|root:om_root|parent:om_parent|thread:omt_fixture',
    attachments: [file], mode: 'http_400',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events.map(event => [event.method, event.message_id, event.reply_in_thread]), [
    ['uploadFile', undefined, undefined], ['reply', 'om_parent', true], ['reply', 'om_root', true],
  ]);
});

for (const status of [401, 403, 429, 500]) {
  test(`HTTP ${status} with a Lark code stops after one send or reply attempt`, () => {
    const card = run({ content: '**Caption**', attachments: [image], mode: `http_${status}` });
    assert.equal(card.status, 1);
    assert.match(card.stderr, new RegExp(`status code ${status}`));
    assert.deepEqual(card.events.map(event => event.method), ['uploadImage', 'send']);

    const reply = run({
      endpoint_id: 'oc_fixture|type:group|root:om_root|parent:om_parent|thread:omt_fixture',
      attachments: [file], mode: `http_${status}`,
    });
    assert.equal(reply.status, 1);
    assert.match(reply.stderr, new RegExp(`status code ${status}`));
    assert.deepEqual(reply.events.map(event => [event.method, event.message_id]), [
      ['uploadFile', undefined], ['reply', 'om_parent'],
    ]);
  });
}

test('file-only packets preserve filenames and send no blank text', () => {
  const result = run({ attachments: [file, { ...file, name: 'second.txt' }] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events.map(event => event.method), ['uploadFile', 'uploadFile', 'send', 'send']);
  assert.deepEqual(result.events.slice(0, 2).map(event => [event.name, event.bytes]),
    [['report.txt', 'fixture bytes'], ['second.txt', 'fixture bytes']]);
  assert.deepEqual(result.events.slice(2).map(event => event.msg_type), ['file', 'file']);
});

test('long mixed sends attach images to the first chunk and keep every part in the topic', () => {
  const result = run({
    endpoint_id: 'oc_fixture|type:group|root:om_root|parent:om_parent|thread:omt_fixture',
    content: 'a'.repeat(2001), attachments: [file, image],
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.events.slice(2);
  assert.deepEqual(replies.map(event => [event.method, event.message_id, event.msg_type, event.reply_in_thread]), [
    ['reply', 'om_parent', 'post', true], ['reply', 'om_root', 'post', true],
    ['reply', 'om_parent', 'text', true], ['reply', 'om_root', 'text', true],
    ['reply', 'om_parent', 'file', true], ['reply', 'om_root', 'file', true],
  ]);
});

test('preflight and upload failures prevent all chat sends', () => {
  const preflight = run({ attachments: [file, { ...file, path: home }] });
  assert.equal(preflight.status, 1);
  assert.match(preflight.stderr, /Attachment 2 preflight failed/);
  assert.deepEqual(preflight.events, []);
  const upload = run({ attachments: [file, file], mode: 'upload_failure' });
  assert.equal(upload.status, 1);
  assert.match(upload.stderr, /Attachment 2 .*file too large/);
  assert.deepEqual(upload.events.map(event => event.method), ['uploadFile', 'uploadFile']);
});

test('rejects an oversized image or file before uploading a preceding attachment', () => {
  const oversized = path.join(home, 'oversized');
  fs.closeSync(fs.openSync(oversized, 'w'));
  for (const [entry, limit] of [[image, 10], [file, 30]]) {
    fs.truncateSync(oversized, limit * 1024 * 1024 + 1);
    const result = run({ attachments: [file, { ...entry, path: oversized }] });
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`Attachment 2 preflight failed: .*${limit} MB`));
    assert.deepEqual(result.events, []);
  }
});

test('send failure reports confirmed deliveries and never falls back to a topic main line', () => {
  const partial = run({ attachments: [file, file, file], mode: 'send_failure' });
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /message 2\/3.*1 message\(s\) confirmed sent/);
  assert.equal(partial.events.filter(event => event.method === 'send').length, 2);
  const topic = run({ endpoint_id: 'oc_fixture|type:group|root:om_root|parent:om_parent|thread:omt_fixture',
    attachments: [file], mode: 'topic_failure' });
  assert.equal(topic.status, 1);
  assert.deepEqual(topic.events.map(event => event.method), ['uploadFile', 'reply', 'reply']);
});

test('argv and stdin without attachments retain ordinary and legacy media delivery', () => {
  for (const content of ['Existing text', `[MEDIA:file]${fixturePath}`]) {
    const argv = run({ args: [packet.endpoint_id, content] });
    const stdin = run({ content });
    assert.equal(argv.status, 0, argv.stderr);
    assert.equal(stdin.status, 0, stdin.stderr);
    assert.deepEqual(argv.events, stdin.events);
  }
});
