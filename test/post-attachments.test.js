import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as postAttachments from '../src/lib/post-attachments.js';

const { extractPostAttachments, applyAttachmentCap, processPostAttachments } = postAttachments;
const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const { name } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const isLark = name === 'zylos-lark';
const platform = isLark ? 'lark' : 'feishu';
const caption = { tag: 'text', text: 'Before < & after' };
const file = (file_key, file_name, is_folder = false) => ({ file_key, file_name, is_folder });

function inbound(chatType, type, body, messageId = 'om_example') {
  return {
    header: { event_type: 'im.message.receive_v1', create_time: 0 },
    event: {
      sender: { sender_id: { user_id: 'sender', open_id: 'ou_sender' } },
      message: { message_id: messageId, chat_id: 'oc_example', chat_type: chatType,
        message_type: type, content: JSON.stringify(body) },
    },
  };
}

// The entry point starts servers and workers on import. Exercise its actual
// handlers with isolated time, access checks, downloads and C4 delivery.
function createHarness({ mediaDir = '/test-media', smart = false, allowed = true, download, history = [] } = {}) {
  const handler = isLark ? 'handleMessageEvent' : 'handleMessage';
  const names = [
    'escapeXml', 'formatMessage', 'extractPostText', 'extractMessageContent',
    'getMixedPostAttachments', 'extractPostBodyText', 'appendPostMetadata',
    'downloadPostAttachments', 'buildSafeDownloadPath', 'resolveMentions',
    'parseMessageItemText', 'getContextWithFallback', handler,
  ];
  if (isLark) names.push('sanitizeApiFileName');
  const functions = names.map(name => {
    const start = source.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'));
    assert.notEqual(start, -1, name);
    return source.slice(start, source.indexOf('\n}', start) + 2);
  });
  const deliveries = [];
  const requests = [];
  const historyEntries = [];
  const errors = [];
  const noop = () => {};
  const yes = () => true;
  const captureDownload = (type) => async (messageId, key, localPath) => {
    requests.push({ type, messageId, key, localPath });
    return download ? download(key, localPath) : { success: true };
  };
  const sandbox = {
    ...postAttachments, crypto, path, MEDIA_DIR: mediaDir,
    Date: class extends Date { constructor() { super('2026-01-01T00:00:00.000Z'); } },
    console: { log: noop, warn: noop, error: (...args) => errors.push(args) },
    config: { owner: { bound: true } },
    botIdentity: { ensureForMessage: noop, openId: 'ou_bot' },
    buildEndpoint: () => 'test-endpoint',
    recordChatType: noop,
    isDuplicate: () => false,
    isDmAllowed: () => allowed,
    isBotMentioned: () => !smart,
    isOwner: () => allowed,
    isGroupAllowed: () => allowed,
    isSenderAllowedInGroup: () => allowed,
    isSmartGroup: () => smart,
    preloadGroupMembers: noop,
    logMessage: noop,
    getGroupContext: () => [],
    addTypingIndicator: noop,
    resolveUserName: () => 'Sender',
    getGroupName: () => 'Test',
    createCursorMarker: noop,
    createRejectReply: noop,
    sendMessage: async () => {},
    replyToMessage: async () => {},
    downloadFile: captureDownload('file'),
    downloadImage: captureDownload('image'),
    sendToC4: (_source, _endpoint, text) => deliveries.push(text),
    _lazyLoadedContainers: new Set(),
    getGroupHistoryLimit: () => 10,
    listMessages: async () => ({ success: true, messages: history }),
    recordHistoryEntry: (_id, entry) => historyEntries.push(entry),
    getInMemoryContext: () => historyEntries,
  };
  const api = vm.runInNewContext(functions.join('\n') + '\n({ handle: ' + handler
    + ', parseMessageItemText, getContextWithFallback })', sandbox);
  return {
    deliveries, requests, historyEntries, errors,
    dispatch: event => api.handle(isLark ? event : event.event),
    parseMessageItemText: api.parseMessageItemText,
    loadHistory: () => api.getContextWithFallback('test-chat', 'om_current'),
  };
}

const legacy = [
  ['pure file', 'file', file('file_example', 'example.pdf'), '[file: example.pdf]', 'example.pdf'],
  ['pure text', 'text', { text: caption.text }, 'Before &lt; &amp; after'],
  ['pure image', 'image', { image_key: 'img_example' }, '[image]', '_example.png'],
  ['image-only post', 'post', { content: [[{ tag: 'img', image_key: 'img_example' }]] },
    '[image] [image, image_key: img_example, msg_id: om_example]', '_example.png'],
  ['old post', 'post', { title: 'Title', content: [[caption]] }, '[Title] Before &lt; &amp; after'],
  ['files object', 'post', { content: [[caption]], files: { file_key: 'not_in_an_array' } }, 'Before &lt; &amp; after'],
  ['missing file key', 'post', { content: [[caption]], files: [{ file_name: 'invalid' }] }, 'Before &lt; &amp; after'],
];

function expectedLegacyDelivery(chatType, body, diskName) {
  const chat = chatType === 'p2p' ? 'DM' : 'GROUP:Test';
  const prefix = isLark
    ? '[Lark ' + chat + ']\n<current-message>\nSender said: '
    : '[Feishu ' + chat + '] Sender said: <current-message>\n';
  const groupPrefix = chatType === 'group' ? 'group-' : '';
  const fileMarker = diskName
    ? ' ---- file: /test-media/' + platform + '-' + groupPrefix + '2026-01-01T00-00-00-000Z-' + diskName
    : '';
  return prefix + body + '\n</current-message>' + fileMarker;
}

for (const chatType of ['p2p', 'group']) {
  for (const [label, type, body, expectedBody, diskName] of legacy) {
    test(chatType + ' preserves the main-branch C4 output for ' + label, async () => {
      const harness = createHarness();
      await harness.dispatch(inbound(chatType, type, body));
      assert.deepEqual(harness.deliveries, [expectedLegacyDelivery(chatType, expectedBody, diskName)]);
    });
  }

  test(chatType + ' preserves the inline post text and downloads and lists each file key once', async () => {
    const harness = createHarness();
    const item = file('file_example', 'example.pdf');
    await harness.dispatch(inbound(chatType, 'post', {
      content: [[caption, { tag: 'file', ...item }]],
      files: [item],
    }));
    assert.equal(harness.requests.length, 1);
    const [{ localPath }] = harness.requests;
    const expected = expectedLegacyDelivery(chatType, 'Before &lt; &amp; after')
      .replace('\n</current-message>', '\n[file: example.pdf, saved: ' + localPath + ']\n</current-message>');
    assert.deepEqual(harness.deliveries, [expected + ' ---- file: ' + localPath]);
  });

  test(chatType + ' delivers the caption and remaining file after image and file failures', async () => {
    const harness = createHarness({
      download: key => key === 'second' ? { success: true } : { success: false, message: key + ' unavailable' },
    });
    await harness.dispatch(inbound(chatType, 'post', {
      content: [[caption, { tag: 'img', image_key: 'img_example' }]],
      files: [file('first', 'first.pdf'), file('second', 'second.pdf')],
    }));
    assert.deepEqual(harness.requests.map(item => item.key), ['img_example', 'first', 'second']);
    const secondPath = harness.requests[2].localPath;
    const expected = expectedLegacyDelivery(chatType, 'Before &lt; &amp; after')
      .replace('\n</current-message>',
        '\n[image download failed: image.jpg]\n[file download failed: first.pdf]\n[file: second.pdf, saved: '
        + secondPath + ']\n</current-message>');
    assert.deepEqual(harness.deliveries, [expected + ' ---- file: ' + secondPath]);
    assert.deepEqual(harness.errors, [
      ['[' + platform + '] Post image download failed:', 'img_example unavailable'],
      ['[' + platform + '] Post file download failed:', 'first unavailable'],
    ]);
  });

  test(chatType + ' rejects a disallowed sender before downloads', async () => {
    const harness = createHarness({ allowed: false });
    await harness.dispatch(inbound(chatType, 'post', { files: [file('first', 'first.pdf')] }));
    assert.deepEqual(harness.requests, []);
    assert.deepEqual(harness.deliveries, []);
  });
}

test('recognizes valid files without text paragraphs', async () => {
  for (const content of [undefined, [], [[]]]) {
    const harness = createHarness();
    await harness.dispatch(inbound('p2p', 'post', { content, files: [file('first', 'first.pdf')] }));
    assert.deepEqual(harness.requests.map(item => item.key), ['first']);
    assert.match(harness.deliveries[0], /\[file: first\.pdf, saved: /);
  }
});

test('smart group without a mention gets metadata and never downloads', async () => {
  const harness = createHarness({ smart: true });
  await harness.dispatch(inbound('group', 'post', {
    content: [[caption, { tag: 'img', image_key: 'image' }]],
    files: [file('first', 'first.pdf'), file('folder', 'reports', true)],
  }));
  assert.deepEqual(harness.requests, []);
  const [delivery] = harness.deliveries;
  assert.match(delivery, /<smart-mode>/);
  assert.match(delivery, /\[image, image_key: image, msg_id: om_example\]/);
  assert.match(delivery, /\[file: first\.pdf, file_key: first, msg_id: om_example\]/);
  assert.match(delivery, /\[folder: reports/);
  assert.doesNotMatch(delivery, /---- file:/);
});

test('history and quotes include file references without downloading', async () => {
  const body = JSON.stringify({ content: [[caption]], files: [file('first', 'first.pdf')] });
  const harness = createHarness({ history: [{ id: 'om_history', type: 'post', content: body }] });
  const quoted = harness.parseMessageItemText({ msg_type: 'post', body: { content: body } }, 'om_quote');
  assert.equal(quoted, caption.text + '\n[file: first.pdf, file_key: first, msg_id: om_quote]');
  await harness.loadHistory();
  assert.equal(harness.historyEntries[0].text, caption.text + '\n[file: first.pdf, file_key: first, msg_id: om_history]');
  assert.deepEqual(harness.requests, []);
});

test('one cap counts valid images, files, and folders, in order', async () => {
  const files = Array.from({ length: 10 }, (_, index) => file('file' + index, 'report' + index));
  const items = extractPostAttachments({
    content: [[{ tag: 'img' }, { tag: 'img', image_key: 'image1' }, { tag: 'img', image_key: 'image2' }]],
    files: [null, file('  ', 'bad'), file('folder', 'reports', true), ...files],
  });
  assert.equal(items.length, 13);
  assert.deepEqual(applyAttachmentCap(items), { kept: items.slice(0, 10), omitted: 3 });
  const requests = [];
  let downloading = false;
  const { lines, paths } = await processPostAttachments({
    messageId: 'om_example', items,
    buildPath: (name, index) => '/' + index + '-' + name,
    download: async (_id, item) => {
      assert.equal(downloading, false, 'downloads must be serial');
      downloading = true;
      await Promise.resolve();
      requests.push(item.key);
      downloading = false;
      return { success: true };
    },
  });
  assert.deepEqual(requests, ['image1', 'image2', ...files.slice(0, 7).map(item => item.file_key)]);
  assert.equal(paths.length, 9);
  assert.match(lines[2], /^\[folder: reports/);
  assert.equal(lines.at(-1), '另有 3 个附件未处理');
});

test('same-name and same-length Chinese filenames keep independent contents', async t => {
  const mediaDir = mkdtempSync(path.join(os.tmpdir(), 'post-attachments-'));
  t.after(() => rmSync(mediaDir, { recursive: true, force: true }));
  const harness = createHarness({
    mediaDir,
    download: (key, localPath) => {
      writeFileSync(localPath, key);
      return { success: true };
    },
  });
  await harness.dispatch(inbound('p2p', 'post', {
    content: [[caption]],
    files: [file('first', '报表.xlsx'), file('second', '报表.xlsx'), file('third', '清单.xlsx')],
  }));
  // A second message with identical attachment indexes and timestamp must also keep its own paths.
  await harness.dispatch(inbound('p2p', 'post', { files: [file('fourth', '报表.xlsx')] }, 'om_other'));
  assert.equal(new Set(harness.requests.map(item => item.localPath)).size, 4);
  for (const request of harness.requests) {
    assert.equal(readFileSync(request.localPath, 'utf8'), request.key);
  }
  const [delivery] = harness.deliveries;
  assert.match(delivery, /Before &lt; &amp; after/);
  assert.equal((delivery.match(/\[file: .*?, saved: /g) || []).length, 3);
  assert.equal((delivery.match(/---- file:/g) || []).length, 1);
});

test('existing safe path builder confines a traversal-like name to the media directory', async () => {
  const harness = createHarness();
  await harness.dispatch(inbound('p2p', 'post', { files: [file('first', '../example.pdf')] }));
  assert.equal(path.dirname(harness.requests[0].localPath), '/test-media');
  assert.match(harness.requests[0].localPath, /-example\.pdf$/);
});

test('a path rejection and a thrown download each leave later attachments usable', async () => {
  const items = extractPostAttachments({ files: [file('path', 'bad path'), file('download', 'bad download'), file('ok', 'good')] });
  const reasons = [];
  const result = await processPostAttachments({
    messageId: 'om_example', items,
    onFailure: (_item, reason) => reasons.push(reason),
    buildPath: name => {
      if (name === 'bad path') throw new Error('invalid path');
      return '/' + name;
    },
    download: async (_id, item) => {
      if (item.key === 'download') throw new Error('download failed');
      return { success: true };
    },
  });
  assert.deepEqual(result.paths, ['/good']);
  assert.deepEqual(result.failures, items.slice(0, 2));
  assert.deepEqual(reasons, ['invalid path', 'download failed']);
  assert.deepEqual(result.lines, ['[file download failed: bad path]', '[file download failed: bad download]', '[file: good, saved: /good]']);
});
