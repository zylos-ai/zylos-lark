/**
 * Preload (`node --import`) for running scripts/send.js against an in-process
 * fake Lark API, with no network. It patches the same client singleton and
 * axios instance that src/lib/message.js uses:
 * - im.message.create / im.message.reply return message ids
 *   `om_create_<n>` / `om_reply_<n>` (n counts all created messages, 1-based),
 * - im.file.create returns a file key,
 * - axios (tenant token + image upload) answers from a stub adapter.
 *
 * FAKE_LARK_SCENARIO (comma-separated) makes some calls fail:
 * - reply-fail:  every reply returns a non-zero code
 * - reply-throw: every reply throws
 * - root-ok:     with reply-fail/reply-throw, a reply to FAKE_LARK_ROOT succeeds
 * - card-fail:   every interactive (card) message returns a non-zero code
 * - create-fail: every create returns a non-zero code
 */
import axios from 'axios';
import { getClient } from '../../src/lib/client.js';

const scenario = new Set((process.env.FAKE_LARK_SCENARIO || '').split(',').filter(Boolean));
const rootId = process.env.FAKE_LARK_ROOT;
let count = 0;
const ok = (kind) => ({ code: 0, data: { message_id: `om_${kind}_${++count}` } });
const fail = (msg) => ({ code: 99999, msg });

const client = getClient();
client.im.message.create = async (req) => {
  if (scenario.has('create-fail')) return fail('create failed');
  if (scenario.has('card-fail') && req.data.msg_type === 'interactive') return fail('card failed');
  return ok('create');
};
client.im.message.reply = async (req) => {
  const rootAllowed = scenario.has('root-ok') && req.path.message_id === rootId;
  if (scenario.has('reply-throw') && !rootAllowed) throw new Error('reply threw');
  if (scenario.has('reply-fail') && !rootAllowed) return fail('reply failed');
  if (scenario.has('card-fail') && req.data.msg_type === 'interactive') return fail('card failed');
  return ok('reply');
};
client.im.file.create = async () => ({ file_key: 'file_fake' });

axios.defaults.adapter = async (config) => ({
  data: String(config.url).includes('tenant_access_token')
    ? { code: 0, tenant_access_token: 't_fake' }
    : { code: 0, data: { image_key: 'img_fake' } },
  status: 200,
  statusText: 'OK',
  headers: {},
  config,
});
