import axios from 'axios';
import { getClient } from '../../src/lib/client.js';

const client = getClient();
const mode = process.env.TEST_SEND_MODE;
let fileCount = 0;
let messageCount = 0;
const capture = event => console.log(`capture ${JSON.stringify(event)}`);

axios.defaults.adapter = async ({ url, data }) => {
  if (url.endsWith('/tenant_access_token/internal')) return { data: { tenant_access_token: 'fixture' } };
  if (!url.endsWith('/images')) throw new Error('Unexpected API call');
  // Consume the real multipart stream from uploadImage, including the opened file.
  await new Promise((resolve, reject) => {
    data.on('data', () => {});
    data.on('error', reject);
    data.on('end', resolve);
    data.resume();
  });
  capture({ method: 'uploadImage' });
  return { data: { code: 0, data: { image_key: 'img_fixture' } } };
};

client.im.file.create = async ({ data }) => {
  const bytes = [];
  for await (const chunk of data.file) bytes.push(chunk);
  capture({ method: 'uploadFile', name: data.file_name, bytes: Buffer.concat(bytes).toString() });
  fileCount++;
  if (mode === 'upload_failure' && fileCount === 2) return { code: 1, msg: 'file too large' };
  return { data: { file_key: `file_${fileCount}` } };
};

function captureSend(method, { path, data }) {
  capture({ method, ...path, ...data, content: JSON.parse(data.content) });
  if (data.msg_type === 'interactive') {
    if (mode === 'card_rejected') return { code: 230099, msg: 'card content rejected' };
    if (mode === 'card_transport_error') throw new Error('connection lost');
  }
  if ((data.msg_type === 'interactive' || path?.message_id === 'om_parent') && mode?.startsWith('http_')) {
    const status = Number(mode.slice(5));
    throw Object.assign(new Error(`Request failed with status code ${status}`), {
      response: { status, data: { code: 230099, msg: 'Lark rejected the message' } },
    });
  }
  if (method === 'reply' && path.message_id === 'om_parent') return { code: 1, msg: 'parent deleted' };
  if (mode === 'topic_failure' && path?.message_id === 'om_root') return { code: 1, msg: 'root deleted' };
  if (mode === 'send_failure' && ++messageCount === 2) return { code: 1, msg: 'send denied' };
  return { code: 0, data: { message_id: 'om_sent' } };
}

client.im.message.reply = async data => captureSend('reply', data);
client.im.message.create = async data => captureSend('send', data);
