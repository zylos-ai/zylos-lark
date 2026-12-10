import fs from 'node:fs';
import path from 'node:path';

const PACKET_FIELDS = ['version', 'c4_id', 'channel', 'endpoint_id', 'session_group', 'content'];
// Limits of the Lark IM upload endpoints, in bytes.
const UPLOAD_LIMIT = { image: 10 * 1024 * 1024, file: 30 * 1024 * 1024 };

function validId(id) {
  if (Number.isSafeInteger(id)) return id > 0;
  return typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
}

function validAttachment(entry) {
  return entry && Object.keys(entry).length === 3 && ['image', 'file'].includes(entry.kind) &&
    typeof entry.path === 'string' && path.isAbsolute(entry.path) && !/[\0\r\n]/.test(entry.path) &&
    typeof entry.name === 'string' && entry.name.length > 0 && !/[/\0\r\n]/.test(entry.name) &&
    entry.name !== '.' && entry.name !== '..';
}

export function parseDeliveryPacket(input) {
  const packet = JSON.parse(input);
  if (!packet || !PACKET_FIELDS.every(field => Object.hasOwn(packet, field)) ||
      Object.keys(packet).some(field => !PACKET_FIELDS.includes(field) && field !== 'attachments') ||
      packet.version !== 1 || !validId(packet.c4_id) || packet.channel !== 'lark' ||
      (packet.endpoint_id !== null && typeof packet.endpoint_id !== 'string') ||
      typeof packet.session_group !== 'string' || typeof packet.content !== 'string') {
    throw new Error('Invalid C4 delivery packet');
  }
  if (Object.hasOwn(packet, 'attachments') && (!Array.isArray(packet.attachments) ||
      packet.attachments.length < 1 || packet.attachments.length > 10 ||
      !packet.attachments.every(validAttachment))) {
    throw new Error('Invalid C4 attachments (expected 1-10 image or file entries)');
  }
  return packet;
}

export async function withOpenAttachments(attachments, send) {
  const opened = [];
  try {
    for (const [index, entry] of attachments.entries()) {
      try {
        const resolved = await fs.promises.realpath(entry.path);
        const handle = await fs.promises.open(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const attachment = { ...entry, handle };
        opened.push(attachment);
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || !(stat.mode & 0o444)) {
          throw new Error('expected a readable, non-empty regular file with one link');
        }
        const limit = UPLOAD_LIMIT[entry.kind];
        if (stat.size > limit) throw new Error(`${entry.kind} exceeds Lark's ${limit / 1024 / 1024} MB upload limit`);
        if (process.platform === 'linux') {
          if (await fs.promises.realpath(`/proc/self/fd/${handle.fd}`) !== resolved) {
            throw new Error('file moved during validation');
          }
        } else {
          const current = await fs.promises.stat(resolved);
          if (current.dev !== stat.dev || current.ino !== stat.ino || await fs.promises.realpath(resolved) !== resolved) {
            throw new Error('file moved during validation');
          }
        }
        attachment.size = stat.size;
      } catch (error) {
        throw new Error(`Attachment ${index + 1} preflight failed: ${error.code || error.message}`);
      }
    }
    return await send(opened);
  } finally {
    await Promise.all(opened.map(({ handle }) => handle.close().catch(() => {})));
  }
}
