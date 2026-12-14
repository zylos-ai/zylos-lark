#!/usr/bin/env node
/**
 * C4 Communication Bridge Interface for zylos-lark
 *
 * Usage:
 *   ./send.js <endpoint_id> "message text"
 *   ./send.js <endpoint_id> "[MEDIA:image]/path/to/image.png"
 *   ./send.js <endpoint_id> "[MEDIA:file]/path/to/document.pdf"
 *
 * Exit codes:
 *   0 - Success
 *   1 - Error
 */

import '../src/lib/load-env.js';
import fs from 'fs';
import path from 'path';

import { getConfig, getCredentials, DATA_DIR } from '../src/lib/config.js';
import { cachedBotOpenId } from '../src/lib/bot-identity.js';
import { hasMarkdownContent } from '../src/lib/markdown.js';
import { chooseReplyTarget } from '../src/lib/reply-target.js';
import { convertAtMentionsForCard, assembleMentions, postTextElements } from '../src/lib/at-mention.js';
import { installConsoleRedaction } from '../src/lib/redact.js';
import { parseDeliveryPacket, withOpenAttachments } from '../src/lib/outbound-attachments.js';
import { buildMarkdownCard, sendToGroup, sendMessage, uploadImage, sendImage, uploadFile, sendFile, replyToMessage, sendMarkdownCard, replyMarkdownCard } from '../src/lib/message.js';

// Same log redaction as the service (src/lib/redact.js).
installConsoleRedaction();

const TYPING_DIR = path.join(DATA_DIR, 'typing');

const MAX_LENGTH = 2000;  // Lark message max length

const args = process.argv.slice(2);
let rawEndpoint, message, attachments;
try {
  if (args.length === 0) {
    const packet = parseDeliveryPacket(fs.readFileSync(0, 'utf8'));
    ({ endpoint_id: rawEndpoint, content: message, attachments } = packet);
  } else if (args.length >= 2) {
    [rawEndpoint] = args;
    message = args.slice(1).join(' ');
  } else {
    throw new Error('Usage: send.js <endpoint_id> <message>, or pass a C4 packet on stdin');
  }
  if (!rawEndpoint) throw new Error('Lark delivery requires a chat endpoint');
} catch (error) {
  console.error(`Error: ${error instanceof SyntaxError ? 'Invalid C4 delivery JSON' : error.message}`);
  process.exit(1);
}

/**
 * Parse structured endpoint string.
 * Format: chatId|type:group|root:rootId|parent:parentId|msg:messageId|thread:threadId
 * Backward compatible: plain chatId without | works as before.
 */
const ENDPOINT_KEYS = new Set(['type', 'root', 'parent', 'msg', 'thread']);

function parseEndpoint(endpoint) {
  const parts = endpoint.split('|');
  const result = { chatId: parts[0] };
  for (const part of parts.slice(1)) {
    const colonIdx = part.indexOf(':');
    if (colonIdx > 0) {
      const key = part.substring(0, colonIdx);
      if (!ENDPOINT_KEYS.has(key)) continue;
      const value = part.substring(colonIdx + 1);
      result[key] = value;
    }
  }
  return result;
}

const parsedEndpoint = parseEndpoint(rawEndpoint);
const endpointId = parsedEndpoint.chatId;

if (!attachments && message.trim() === '[SKIP]') {
  markTypingDone(parsedEndpoint.msg);
  process.exit(0);
}

// Check if component is enabled
const config = getConfig();
if (!config.enabled) {
  console.error('Error: lark is disabled in config');
  process.exit(1);
}

// Parse media prefix
const mediaMatch = message.match(/^\[MEDIA:(\w+)\](.+)$/);

/**
 * Split long message into chunks (markdown-aware).
 * Ensures code blocks (```) are not split across chunks.
 */
function splitMessage(text, maxLength) {
  if (text.length <= maxLength) return [text];

  const chunks = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      const finalChunk = remaining.trim();
      if (finalChunk.length > 0) {
        chunks.push(finalChunk);
      }
      break;
    }

    let breakAt = maxLength;

    // Check if we're inside a code block at the break point
    const segment = remaining.substring(0, breakAt);
    const fenceMatches = segment.match(/```/g);
    const insideCodeBlock = fenceMatches && fenceMatches.length % 2 !== 0;

    if (insideCodeBlock) {
      const lastFenceStart = segment.lastIndexOf('```');
      const lineBeforeFence = remaining.lastIndexOf('\n', lastFenceStart - 1);
      if (lineBeforeFence > maxLength * 0.2) {
        breakAt = lineBeforeFence;
      } else {
        const fenceEnd = remaining.indexOf('```', lastFenceStart + 3);
        if (fenceEnd !== -1) {
          const blockEnd = remaining.indexOf('\n', fenceEnd + 3);
          breakAt = blockEnd !== -1 ? blockEnd + 1 : fenceEnd + 3;
        }
        if (breakAt > maxLength) {
          breakAt = maxLength;
        }
      }
    } else {
      const chunk = remaining.substring(0, breakAt);

      const lastParaBreak = chunk.lastIndexOf('\n\n');
      if (lastParaBreak > maxLength * 0.3) {
        breakAt = lastParaBreak + 1;
      } else {
        const lastNewline = chunk.lastIndexOf('\n');
        if (lastNewline > maxLength * 0.3) {
          breakAt = lastNewline;
        } else {
          const lastSpace = chunk.lastIndexOf(' ');
          if (lastSpace > maxLength * 0.3) {
            breakAt = lastSpace;
          }
        }
      }
    }

    const nextChunk = remaining.substring(0, breakAt).trim();
    if (nextChunk.length > 0) {
      chunks.push(nextChunk);
    }
    remaining = remaining.substring(breakAt).trim();
  }

  return chunks;
}

// Card max content length (Lark card body limit ~28KB JSON; keep text under 4000 for safety)
const CARD_MAX_LENGTH = 4000;

// Inside a Lark topic thread (endpoint has `thread:`), keep replies in the thread.
function threadOpts() {
  return { replyInThread: Boolean(parsedEndpoint.thread) };
}

/**
 * Send a single chunk as a markdown card, with routing logic.
 * Falls back to plain text on card failure.
 */
async function sendCardChunk(chunk, isFirstChunk) {
  const { chatId } = parsedEndpoint;
  // The card API speaks a different @-mention syntax than text messages do
  // (<at id=x></at> vs <at user_id="x">Name</at>). Callers write the text form —
  // it is the only one documented for c4-send and the one that works on the
  // text path — so convert here, or every mention in a markdown-bearing message
  // renders as literal text and notifies nobody. See src/lib/at-mention.js.
  const cardChunk = convertAtMentionsForCard(chunk);
  // p2p DMs only reply-to inside a topic thread (see reply-target.js).
  const replyTarget = chooseReplyTarget(parsedEndpoint, { isFirstChunk });
  let result;

  if (replyTarget) {
    try {
      result = await replyMarkdownCard(replyTarget, cardChunk, threadOpts());
    } catch (err) {
      console.log('[lark] Card reply threw, falling back:', err.message);
      result = { success: false };
    }
    if (!result.success) {
      result = await sendMarkdownCard(chatId, cardChunk);
    }
  } else {
    result = await sendMarkdownCard(chatId, cardChunk);
  }

  return result;
}

/**
 * Send text message with auto-chunking.
 * When useMarkdownCard is enabled and text contains markdown, sends as interactive card.
 * Routing logic (unified for DM and group):
 *   - Topic/reply (root exists): ALL chunks reply to parent||root (stay in thread)
 *   - Group @mention (no root): first chunk replies to msg, rest use sendToGroup
 *   - DM (no root): sendMessage directly
 *   - Fallback: sendToGroup
 * Reply failures fall back to sendMessage (DM) or sendToGroup (group).
 */
async function sendText(endpoint, text) {
  // Assemble plain-text `@name` into real Lark <at> mentions BEFORE the
  // text/card fork and BEFORE splitMessage — so both send paths behave
  // identically, the produced <at> tags are never split across chunks, and the
  // (possibly one) members lookup runs exactly once per message. Group chats
  // only; p2p and anything unresolved pass through unchanged. `botOpenId` (the
  // identity index.js caches in config, ignored if it belongs to another app)
  // enforces self-mention suppression; if absent, assembly still runs and
  // simply skips suppression. See at-mention.js.
  const botOpenId = cachedBotOpenId(config.bot, getCredentials().app_id);
  text = await assembleMentions(text, parsedEndpoint, { botOpenId });
  const useCard = config.message?.useMarkdownCard && hasMarkdownContent(text);
  const maxLen = useCard ? CARD_MAX_LENGTH : MAX_LENGTH;
  const chunks = splitMessage(text, maxLen);
  const { chatId, root, parent, msg, type } = parsedEndpoint;
  const isDM = type === 'p2p';
  const isGroup = type === 'group';

  for (let i = 0; i < chunks.length; i++) {
    let result;
    const isFirstChunk = i === 0;

    if (useCard) {
      result = await sendCardChunk(chunks[i], isFirstChunk);
      // Fall back to plain text if card sending fails
      if (!result.success) {
        console.log('[lark] Card send failed, falling back to text:', result.message);
        // Re-split: card chunks (up to 4000) may exceed plain text limit (2000)
        const subChunks = splitMessage(chunks[i], MAX_LENGTH);
        for (let j = 0; j < subChunks.length; j++) {
          result = await sendPlainTextChunk(endpoint, subChunks[j], isFirstChunk && j === 0);
          if (!result.success) break;
        }
      }
    } else {
      result = await sendPlainTextChunk(endpoint, chunks[i], isFirstChunk);
    }

    if (!result.success) {
      throw new Error(result.message);
    }
    // Small delay between chunks
    if (i < chunks.length - 1) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  if (chunks.length > 1) {
    console.log(`Sent ${chunks.length} chunks`);
  }
}

/**
 * Send a single chunk as plain text with routing logic.
 */
async function sendPlainTextChunk(endpoint, chunk, isFirstChunk) {
  const { chatId, type } = parsedEndpoint;
  const isDM = type === 'p2p';
  // p2p DMs only reply-to inside a topic thread (see reply-target.js).
  const replyTarget = chooseReplyTarget(parsedEndpoint, { isFirstChunk });
  let result;

  if (replyTarget) {
    try {
      result = await replyToMessage(replyTarget, chunk, 'text', threadOpts());
    } catch (err) {
      console.log('[lark] Reply threw, falling back:', err.message);
      result = { success: false };
    }
    if (!result.success) {
      console.log('[lark] Reply failed, falling back:', result.message);
      result = isDM
        ? await sendMessage(chatId, chunk, 'chat_id', 'text')
        : await sendToGroup(endpoint, chunk);
    }
  } else if (isDM) {
    result = await sendMessage(chatId, chunk, 'chat_id', 'text');
  } else {
    result = await sendToGroup(endpoint, chunk);
  }

  return result;
}

/**
 * Send media (image or file).
 * Thread-aware: in topic threads, reply to parent||root to stay in topic.
 */
async function sendMedia(type, filePath) {
  const trimmedPath = filePath.trim();
  const { chatId, root, parent } = parsedEndpoint;
  // p2p DMs only reply-to inside a topic thread (see reply-target.js).
  const replyTarget = chooseReplyTarget(parsedEndpoint);

  if (type === 'image') {
    const uploadResult = await uploadImage(trimmedPath);
    if (!uploadResult.success) {
      throw new Error(`Failed to upload image: ${uploadResult.message}`);
    }
    if (replyTarget) {
      try {
        const result = await replyToMessage(replyTarget, JSON.stringify({ image_key: uploadResult.imageKey }), 'image', threadOpts());
        if (result.success) return;
        console.log('[lark] Image reply failed, falling back to sendImage:', result.message);
        if (parent && root && parent !== root) {
          const rootReply = await replyToMessage(root, JSON.stringify({ image_key: uploadResult.imageKey }), 'image', threadOpts());
          if (rootReply.success) return;
          console.log('[lark] Image root reply fallback failed, falling back to sendImage:', rootReply.message);
        }
      } catch (err) {
        console.log('[lark] Image reply threw, falling back:', err.message);
        if (parent && root && parent !== root) {
          try {
            const rootReply = await replyToMessage(root, JSON.stringify({ image_key: uploadResult.imageKey }), 'image', threadOpts());
            if (rootReply.success) return;
          } catch {}
        }
      }
    }
    const sendResult = await sendImage(chatId, uploadResult.imageKey);
    if (!sendResult.success) {
      throw new Error(`Failed to send image: ${sendResult.message}`);
    }
  } else if (type === 'file') {
    const uploadResult = await uploadFile(trimmedPath);
    if (!uploadResult.success) {
      throw new Error(`Failed to upload file: ${uploadResult.message}`);
    }
    if (replyTarget) {
      try {
        const result = await replyToMessage(replyTarget, JSON.stringify({ file_key: uploadResult.fileKey }), 'file', threadOpts());
        if (result.success) return;
        console.log('[lark] File reply failed, falling back to sendFile:', result.message);
        if (parent && root && parent !== root) {
          const rootReply = await replyToMessage(root, JSON.stringify({ file_key: uploadResult.fileKey }), 'file', threadOpts());
          if (rootReply.success) return;
          console.log('[lark] File root reply fallback failed, falling back to sendFile:', rootReply.message);
        }
      } catch (err) {
        console.log('[lark] File reply threw, falling back:', err.message);
        if (parent && root && parent !== root) {
          try {
            const rootReply = await replyToMessage(root, JSON.stringify({ file_key: uploadResult.fileKey }), 'file', threadOpts());
            if (rootReply.success) return;
          } catch {}
        }
      }
    }
    const sendResult = await sendFile(chatId, uploadResult.fileKey);
    if (!sendResult.success) {
      throw new Error(`Failed to send file: ${sendResult.message}`);
    }
  } else {
    throw new Error(`Unsupported media type: ${type}`);
  }
}

async function sendAttachmentMessage(part, isFirstChunk) {
  const { chatId, root, thread } = parsedEndpoint;
  const target = chooseReplyTarget(parsedEndpoint, { isFirstChunk });
  let rejectedCode;
  if (target) {
    const destinations = root && target !== root ? [target, root] : [target];
    for (const destination of destinations) {
      const result = await replyToMessage(destination, part.content, part.type, threadOpts());
      if (result.success) {
        if (rejectedCode !== undefined) {
          console.warn(`[lark] First attempt rejected (code=${rejectedCode}). Replied to the topic root. Delivered once.`);
        }
        return result;
      }
      // A transport failure has an unknown delivery outcome. Retrying could duplicate it.
      if (result.code === undefined) return result;
      if (destination === destinations.at(-1) && (root || thread)) return result;
      rejectedCode = result.code;
    }
  } else if (root || thread) {
    return { success: false, message: 'The topic has no usable reply target' };
  }
  const result = await sendMessage(chatId, part.content, 'chat_id', part.type);
  if (result.success && rejectedCode !== undefined) {
    console.warn(`[lark] First attempt rejected (code=${rejectedCode}). Sent to the chat instead. Delivered once.`);
  }
  return result;
}

function attachmentPost(text, images) {
  const content = text ? [postTextElements(text)] : [];
  for (const { key } of images) content.push([{ tag: 'img', image_key: key }]);
  return { type: 'post', content: { en_us: { content } } };
}

function attachmentBodyPart(text, images, useCard) {
  if (useCard) {
    const card = buildMarkdownCard(convertAtMentionsForCard(text));
    for (const { key, name } of images) {
      card.body.elements.push({ tag: 'img', img_key: key, alt: { tag: 'plain_text', content: name } });
    }
    return { type: 'interactive', content: card, fallback: attachmentPost(text, images) };
  }
  if (!images.length) return { type: 'text', content: text };
  return attachmentPost(text, images);
}

async function sendWithAttachments(text, entries) {
  const images = [];
  const files = [];
  // Finish every upload before sending any message to the chat.
  for (const [index, { kind, path: filePath, name, handle, size }] of entries.entries()) {
    const stream = handle.createReadStream({ autoClose: false, start: 0, end: size - 1 });
    // The SDK's multipart serializer uses this value as the upload filename.
    stream.path = name;
    try {
      const source = { name, stream, size };
      const result = kind === 'image' ? await uploadImage(filePath, 'message', source) : await uploadFile(filePath, undefined, source);
      const key = result.imageKey ?? result.fileKey;
      if (!result.success || !key) {
        throw new Error(`Attachment ${index + 1} (${kind}) upload failed before any chat message was sent: ${result.message}`);
      }
      if (kind === 'image') images.push({ key, name });
      else files.push({ type: 'file', content: { file_key: key } });
    } finally {
      stream.destroy();
    }
  }

  if (text.trim()) {
    const botOpenId = cachedBotOpenId(config.bot, getCredentials().app_id);
    text = await assembleMentions(text, parsedEndpoint, { botOpenId });
  }
  const useCard = config.message?.useMarkdownCard && hasMarkdownContent(text);
  const chunks = text.trim() ? splitMessage(text, useCard ? CARD_MAX_LENGTH : MAX_LENGTH) : [];
  if (images.length && !chunks.length) chunks.push('');
  const parts = chunks.map((chunk, index) => attachmentBodyPart(chunk, index === 0 ? images : [], useCard));
  parts.push(...files);
  for (const [index, part] of parts.entries()) {
    let result = await sendAttachmentMessage(part, index === 0);
    if (!result.success && part.fallback && Number.isInteger(result.code) && result.code !== 0) {
      const rejectedCode = result.code;
      result = await sendAttachmentMessage(part.fallback, index === 0);
      if (result.success) {
        console.warn(`[lark] First attempt rejected (code=${rejectedCode}). Sent as a post. Delivered once.`);
      }
    }
    if (!result.success) {
      throw new Error(`Lark attachment delivery stopped at message ${index + 1}/${parts.length}. ` +
        `${index} message(s) confirmed sent. ${result.message}`);
    }
  }
}

/**
 * Write a typing-done marker file so index.js can remove the typing indicator.
 */
function markTypingDone(msgId) {
  if (!msgId) return;
  try {
    const safeMsgId = String(msgId).replace(/[^a-zA-Z0-9_-]/g, '_');
    fs.mkdirSync(TYPING_DIR, { recursive: true });
    const donePath = path.resolve(TYPING_DIR, `${safeMsgId}.done`);
    if (!donePath.startsWith(path.resolve(TYPING_DIR) + path.sep)) return;
    fs.writeFileSync(donePath, String(Date.now()));
  } catch {
    // Non-critical
  }
}

/**
 * Notify index.js to record the bot's outgoing message into in-memory history.
 */
async function recordOutgoing(text) {
  let internalToken = process.env.LARK_INTERNAL_TOKEN;
  if (!internalToken) {
    // Fallback: read token from file (written by index.js at startup)
    try {
      internalToken = fs.readFileSync(path.join(DATA_DIR, '.internal-token'), 'utf8').trim();
    } catch {}
  }
  if (!internalToken) {
    console.warn('[lark] Warning: LARK_INTERNAL_TOKEN not set — skipping record-outgoing');
    return;
  }
  const truncatedText = String(text || '').slice(0, 4000);
  const port = config.webhook_port || 3457;
  const body = JSON.stringify({
    chatId: parsedEndpoint.chatId,
    threadId: parsedEndpoint.thread || null,
    text: truncatedText
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    await fetch(`http://127.0.0.1:${port}/internal/record-outgoing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Token': internalToken,
      },
      body,
      signal: controller.signal
    });
  } catch { /* non-critical */ }
  finally {
    clearTimeout(timeout);
  }
}

async function send() {
  try {
    if (attachments) {
      await withOpenAttachments(attachments, entries => sendWithAttachments(message, entries));
      await recordOutgoing([message, ...attachments.map(({ kind }) => `[sent ${kind}]`)].filter(Boolean).join('\n'));
    } else if (mediaMatch) {
      const [, mediaType, mediaPath] = mediaMatch;
      await sendMedia(mediaType, mediaPath);
      await recordOutgoing(mediaType === 'image' ? '[sent image]' : '[sent file]');
    } else {
      await sendText(endpointId, message);
      await recordOutgoing(message);
    }
    markTypingDone(parsedEndpoint.msg);
    console.log('Message sent successfully');
    process.exit(0);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

send();
