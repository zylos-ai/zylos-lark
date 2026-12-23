import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
// Evaluate the actual inbound handler and formatter without starting the channel service.
const handler = source.slice(source.indexOf('async function handleMessageEvent('), source.indexOf('// Express app'));
const formatter = source.slice(source.indexOf('function formatMessage('), source.indexOf('/**\n * Extract text from a Lark post'));

async function receiveAudio({ mentioned, smart, thread }) {
  const deliveries = [];
  const cursors = [];
  const context = {
    console: { log() {}, warn() {} },
    botIdentity: { ensureForMessage: async () => {}, openId: 'bot' },
    extractMessageContent: async () => ({ text: '', imageKeys: [], audioKey: 'audio' }),
    buildEndpoint: () => 'group-endpoint',
    recordChatType() {},
    isBotMentioned: mentions => mentions?.some(m => m.id.open_id === 'bot'),
    isOwner: () => false,
    config: { groupPolicy: 'allowlist' },
    isGroupAllowed: () => true,
    isSmartGroup: () => smart,
    isSenderAllowedInGroup: () => true,
    preloadGroupMembers: async () => {},
    logMessage: async () => {},
    getGroupContext: async () => [{ user_name: 'Earlier', text: 'group history' }],
    updateCursor: (...args) => cursors.push(args),
    addTypingIndicator() {},
    getContextWithFallback: async () => [{ user_name: 'Earlier', text: 'thread history', message_id: 'root' }],
    pinRootMessage: messages => messages,
    fetchQuotedMessage: async () => ({ sender: 'Earlier', text: 'quoted text' }),
    resolveUserName: async () => 'Sender',
    resolveMentions: text => text,
    getGroupName: () => 'Test group',
    createRejectReply: () => () => {},
    VOICE_ENABLED: false,
    escapeXml: String,
    sendToC4: (...args) => deliveries.push(args),
  };
  const receive = vm.runInNewContext(formatter + handler + '\nhandleMessageEvent', context);
  await receive({ header: { create_time: '0' }, event: {
    message: {
      chat_type: 'group', chat_id: 'chat', message_id: 'message',
      message_type: 'audio', content: '{"file_key":"audio"}',
      mentions: mentioned ? [{ id: { open_id: 'bot' } }] : [],
      ...(thread ? { thread_id: 'thread', root_id: 'root' } : { parent_id: 'parent' }),
    },
    sender: { sender_id: { user_id: 'sender', open_id: 'sender-open' } },
  } });
  return { deliveries, cursors };
}

for (const thread of [false, true]) {
  test('mentioned group audio with ASR unavailable preserves ' + (thread ? 'thread' : 'quote') + ' context', async () => {
    const { deliveries, cursors } = await receiveAudio({ mentioned: true, smart: thread, thread });
    assert.equal(deliveries.length, 1);
    const [channel, endpoint, message, reject, delivered] = deliveries[0];
    assert.equal(channel, 'lark');
    assert.equal(endpoint, 'group-endpoint');
    assert.match(message, /\[Lark GROUP:Test group\]/);
    assert.match(message, /Sender said: \[语音转文字暂不支持，请发送文字\]/);
    assert.doesNotMatch(message, /<smart-mode>/);
    if (thread) {
      assert.match(message, /<thread-root>\n\[Earlier\]: thread history/);
    } else {
      assert.match(message, /<group-context>\n\[Earlier\]: group history/);
      assert.match(message, /<replying-to>\n\[Earlier\]: quoted text/);
    }
    assert.equal(typeof reject, 'function');
    assert.equal(cursors.length, 0);
    delivered();
    assert.deepEqual(cursors, [['chat', 'message']]);
  });
}

test('smart group audio without a bot mention remains skipped', async () => {
  const { deliveries, cursors } = await receiveAudio({ mentioned: false, smart: true });
  assert.equal(deliveries.length, 0);
  assert.equal(cursors.length, 0);
});
