#!/usr/bin/env node
/**
 * zylos-lark - Lark Bot Service
 *
 * Webhook server for receiving Lark messages and routing to Claude.
 */

import { Worker } from 'node:worker_threads';
import './lib/load-env.js';
import express from 'express';
import crypto from 'crypto';
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

import { getConfig, watchConfig, saveConfig, stopWatching, DATA_DIR, getCredentials } from './lib/config.js';
import { downloadImage, downloadFile, downloadAudio, sendMessage, replyToMessage, extractPermissionError, addReaction, removeReaction, listMessages } from './lib/message.js';
import { describePostAttachments, getMixedPostAttachments, processPostAttachments } from './lib/post-attachments.js';
import { extractInteractiveText } from './lib/card-text.js';
import { getUserInfo } from './lib/contact.js';
import { listChatMembers } from './lib/chat.js';
import { getBotInfo, setBotIdentity } from './lib/client.js';
import { createBotIdentity, isBotMentioned, botIdentityConfigUpdate } from './lib/bot-identity.js';
import { createMessageDeduper, MESSAGE_DEDUP_TTL_MS } from './lib/message-dedup.js';
import { delayedDeliveryNotice, delayThresholdMs, messageSentAt } from './lib/delivery-delay.js';
import { createChatHistoryStore } from './lib/chat-history-store.js';
import { startWebSocket, stopWebSocket, getConnectionState } from './lib/transport/websocket.js';
import { sendToC4, createRejectReply } from './lib/c4.js';
import { deliverRejectNotice } from './lib/reject-notice.js';
import { buildEndpoint } from './lib/endpoint.js';
import { recordChatType } from './lib/session-group.js';
import { installConsoleRedaction, registerSecrets } from './lib/redact.js';

// Keep credentials out of the PM2 logs, whatever logs them (src/lib/redact.js).
installConsoleRedaction();

const INTERNAL_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.LARK_INTERNAL_TOKEN = INTERNAL_TOKEN;
registerSecrets(INTERNAL_TOKEN);
// Persist token to file so send.js (spawned by C4 in a separate process tree) can read it
const TOKEN_FILE = path.join(DATA_DIR, '.internal-token');
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, INTERNAL_TOKEN, { mode: 0o600 });
} catch (err) {
  console.error(`[lark] Failed to write internal token file: ${err.message}`);
}


// Initialize
console.log(`[lark] Starting...`);
console.log(`[lark] Data directory: ${DATA_DIR}`);

// Ensure directories exist
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
fs.mkdirSync(LOGS_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

function sanitizeApiFileName(fileName) {
  const baseName = path.basename(fileName === undefined || fileName === null ? 'file' : String(fileName));
  const sanitized = baseName.replace(/[^a-zA-Z0-9._-]/g, '_');
  return sanitized || 'file';
}

function buildSafeDownloadPath(downloadDir, prefix, apiFileName) {
  const safeFileName = sanitizeApiFileName(apiFileName);
  const filePath = path.join(downloadDir, `${prefix}${safeFileName}`);
  const resolvedDir = path.resolve(downloadDir);
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(resolvedDir + path.sep)) {
    throw new Error('Resolved path escapes download directory');
  }
  return resolvedPath;
}

// State files
const CURSORS_PATH = path.join(DATA_DIR, 'group-cursors.json');
const USER_CACHE_PATH = path.join(DATA_DIR, 'user-cache.json');

// ============================================================
// Message deduplication
// ============================================================
const messageDeduper = createMessageDeduper({
  ttlMs: MESSAGE_DEDUP_TTL_MS,
  logDuplicate: (messageId) => {
    console.log(`[lark] Duplicate message_id ${messageId}, skipping`);
  }
});

function isDuplicate(messageId) {
  return messageDeduper.checkAndMark(messageId);
}

// Periodic cleanup of expired dedup entries (avoids accumulation in low-traffic chats)
const dedupCleanupInterval = setInterval(() => {
  messageDeduper.sweepExpired();
}, MESSAGE_DEDUP_TTL_MS);

// Load configuration
let config = getConfig();
registerSecrets(getCredentials().app_secret, config.bot?.encrypt_key, config.bot?.verification_token);
console.log(`[lark] Config loaded, enabled: ${config.enabled}`);

if (!config.enabled) {
  console.log(`[lark] Component disabled in config, exiting.`);
  process.exit(0);
}

// Bot identity: one object read by every consumer so a later recovery takes
// effect without a restart (see src/lib/bot-identity.js).
let currentAppId = '';
try {
  currentAppId = getCredentials().app_id || '';
} catch {}
const botIdentity = createBotIdentity({
  fetchBotInfo: getBotInfo,
  appId: currentAppId,
  onChange: (identity) => setBotIdentity(identity),
  // Persist open_id + app_id so the next start (and the short-lived send.js
  // process, which suppresses self-mentions) has the identity without an API
  // call. Skipped when already current.
  persist: (identity) => {
    const next = botIdentityConfigUpdate(config, identity);
    if (!next) return;
    config = next;
    saveConfig(config);
  },
});
botIdentity.loadCached(config.bot);

// Watch for config changes
watchConfig((newConfig) => {
  console.log(`[lark] Config reloaded`);
  config = newConfig;
  registerSecrets(newConfig.bot?.encrypt_key, newConfig.bot?.verification_token);
  if (!newConfig.enabled) {
    console.log(`[lark] Component disabled, stopping...`);
    shutdown();
  }
});

// Load/save group cursors
function loadCursors() {
  try {
    if (fs.existsSync(CURSORS_PATH)) {
      return JSON.parse(fs.readFileSync(CURSORS_PATH, 'utf-8'));
    }
  } catch {}
  return {};
}

function saveCursors(cursors) {
  const tmpPath = CURSORS_PATH + '.tmp';
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(cursors, null, 2));
    fs.renameSync(tmpPath, CURSORS_PATH);
    return true;
  } catch (err) {
    console.log(`[lark] Failed to save cursors: ${err.message}`);
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    return false;
  }
}

// ============================================================
// Typing indicator (emoji reaction on message while processing)
// ============================================================
const TYPING_EMOJI = 'Typing';  // ⌨️ keyboard typing indicator
const TYPING_TIMEOUT = 120 * 1000; // 120 seconds max

// Track active typing indicators: Map<messageId, { reactionId, timer }>
const activeTypingIndicators = new Map();

/**
 * Add a typing indicator (emoji reaction) to a message.
 */
async function addTypingIndicator(messageId) {
  try {
    const result = await addReaction(messageId, TYPING_EMOJI);
    if (result.success && result.reactionId) {
      const timer = setTimeout(() => {
        removeTypingIndicator(messageId);
      }, TYPING_TIMEOUT);

      activeTypingIndicators.set(messageId, {
        reactionId: result.reactionId,
        timer,
      });

      return true;
    }
  } catch (err) {
    console.log(`[lark] Failed to add typing indicator: ${err.message}`);
  }
  return false;
}

/**
 * Remove a typing indicator from a message.
 */
async function removeTypingIndicator(messageId) {
  const state = activeTypingIndicators.get(messageId);
  if (!state) return;

  clearTimeout(state.timer);
  let removed = false;

  try {
    const result = await removeReaction(messageId, state.reactionId);
    if (result.success) {
      removed = true;
    } else {
      await new Promise(r => setTimeout(r, 1000));
      const retry = await removeReaction(messageId, state.reactionId);
      removed = retry.success;
    }
  } catch (err) {
    console.log(`[lark] Failed to remove typing indicator: ${err.message}`);
  }

  if (removed) {
    activeTypingIndicators.delete(messageId);
  } else {
    // Deferred retry to avoid orphaned emoji reaction
    state.timer = setTimeout(() => {
      removeReaction(messageId, state.reactionId)
        .catch(() => {})
        .finally(() => activeTypingIndicators.delete(messageId));
    }, 10000);
  }
}

/**
 * Check for typing-done marker files written by send.js.
 */
const TYPING_DIR = path.join(DATA_DIR, 'typing');
fs.mkdirSync(TYPING_DIR, { recursive: true });

// Clean up stale typing markers from previous run
try {
  const staleFiles = fs.readdirSync(TYPING_DIR);
  for (const f of staleFiles) {
    try { fs.unlinkSync(path.join(TYPING_DIR, f)); } catch {}
  }
  if (staleFiles.length > 0) console.log(`[lark] Cleaned ${staleFiles.length} stale typing markers`);
} catch {}

function checkTypingDoneMarkers() {
  try {
    const files = fs.readdirSync(TYPING_DIR);
    const now = Date.now();
    for (const file of files) {
      if (!file.endsWith('.done')) continue;
      const messageId = file.replace('.done', '');
      const filePath = path.join(TYPING_DIR, file);

      if (activeTypingIndicators.has(messageId)) {
        removeTypingIndicator(messageId);
        console.log(`[lark] Typing indicator removed for ${messageId} (reply sent)`);
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      } else {
        try {
          const content = fs.readFileSync(filePath, 'utf8');
          const markerTime = parseInt(content, 10);
          if (now - markerTime > 60000) {
            fs.unlinkSync(filePath);
          }
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

// Poll for typing-done markers every 2 seconds
const typingCheckInterval = setInterval(checkTypingDoneMarkers, 2000);

// ============================================================
// Permission error tracking (cooldown to avoid spam)
// ============================================================
const PERMISSION_ERROR_COOLDOWN = 5 * 60 * 1000; // 5 minutes
let lastPermissionErrorNotified = 0;

function handlePermissionError(permErr) {
  const now = Date.now();
  if (now - lastPermissionErrorNotified < PERMISSION_ERROR_COOLDOWN) return;
  lastPermissionErrorNotified = now;

  const grantUrl = permErr.grantUrl || '';
  const msg = `[System] Lark API permission error (code ${permErr.code}): ${permErr.message}`;
  const detail = grantUrl
    ? `${msg}\nGrant permissions at: ${grantUrl}`
    : msg;

  console.error(`[lark] ${detail}`);

  if (config.owner?.bound && config.owner?.open_id) {
    const alertText = `[Lark SYSTEM] Permission error detected: ${permErr.message}${grantUrl ? '\nAdmin grant URL: ' + grantUrl : ''}`;
    sendMessage(config.owner.open_id, alertText, 'open_id', 'text')
      .catch(e => console.error('[lark] Failed to send permission alert to owner:', e.message));
  }
}

// ============================================================
// User name cache with TTL (in-memory primary, file for cold start)
// ============================================================
const SENDER_NAME_TTL = 60 * 60 * 1000; // 1 hour

const userCacheMemory = new Map();

function loadUserCacheFromFile() {
  try {
    if (fs.existsSync(USER_CACHE_PATH)) {
      const data = JSON.parse(fs.readFileSync(USER_CACHE_PATH, 'utf-8'));
      const now = Date.now();
      for (const [userId, name] of Object.entries(data)) {
        if (typeof name === 'string') {
          userCacheMemory.set(userId, { name, expireAt: now + SENDER_NAME_TTL });
        }
      }
      console.log(`[lark] Loaded ${userCacheMemory.size} names from file cache`);
    }
  } catch (err) {
    console.log(`[lark] Failed to load user cache file: ${err.message}`);
  }
}

let _userCacheDirty = false;
function persistUserCache() {
  if (!_userCacheDirty) return;
  const obj = {};
  for (const [userId, entry] of userCacheMemory) {
    obj[userId] = entry.name;
  }
  const tmpPath = USER_CACHE_PATH + '.tmp';
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2));
    fs.renameSync(tmpPath, USER_CACHE_PATH);
    _userCacheDirty = false;
  } catch (err) {
    _userCacheDirty = true;
    console.log(`[lark] Failed to persist user cache: ${err.message}`);
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
}

// Persist cache every 5 minutes
const userCachePersistInterval = setInterval(persistUserCache, 5 * 60 * 1000);

// Load file cache on startup
loadUserCacheFromFile();

let groupCursors = loadCursors();

// ============================================================
// In-memory chat history (replaces file-based context building)
// File logs are kept for audit; this Map is used for fast context.
// ============================================================
const DEFAULT_HISTORY_LIMIT = 5;
// Bounded by key count (LRU) and idle TTL; see src/lib/chat-history-store.js.
// Both limits are read from config on each use, so hot-reload applies.
const chatHistories = createChatHistoryStore({
  maxChats: () => config.message?.history_max_chats,
  idleTtlMs: () => {
    const hours = Number(config.message?.history_idle_ttl_hours);
    return Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : undefined;
  },
  // Let an evicted container lazy-load from the API again on next use.
  onEvict: (key) => _lazyLoadedContainers.delete(key),
});

// Hourly idle sweep so quiet processes also release expired histories
// (writes sweep lazily as well).
const chatHistorySweepInterval = setInterval(() => chatHistories.sweep(), 60 * 60 * 1000);
chatHistorySweepInterval.unref();

function recordHistoryEntry(chatId, entry) {
  const normalizedChatId = chatId === undefined || chatId === null ? '' : String(chatId);
  chatHistories.record(normalizedChatId, entry, getGroupHistoryLimit(normalizedChatId));
}

function sortContextChronologically(messages) {
  return [...messages].sort((a, b) => {
    const timeA = Date.parse(a.timestamp || '') || 0;
    const timeB = Date.parse(b.timestamp || '') || 0;
    if (timeA !== timeB) return timeA - timeB;
    return String(a.message_id || '').localeCompare(String(b.message_id || ''));
  });
}

function getInMemoryContext(chatId, currentMessageId, { afterMessageId = null } = {}) {
  const normalizedChatId = chatId === undefined || chatId === null ? '' : String(chatId);
  const history = chatHistories.get(normalizedChatId);
  if (!history || history.length === 0) return [];

  const limit = getGroupHistoryLimit(normalizedChatId);
  const filtered = sortContextChronologically(
    history.filter(m => m.message_id !== currentMessageId)
  );

  let window = filtered;
  if (afterMessageId) {
    const cursorIndex = filtered.findIndex(m => m.message_id === afterMessageId);
    if (cursorIndex !== -1) {
      window = filtered.slice(cursorIndex + 1);
    }
  }

  const count = Math.min(limit, window.length);
  return window.slice(-count);
}

/**
 * Pin the root message to the first position in thread context.
 * If root was trimmed by the context limit, fetch it from the full history.
 */
function pinRootMessage(context, rootId, threadId) {
  if (!rootId || !context) return context;
  const result = [...context];
  const rootIdx = result.findIndex(m => m.message_id === rootId);
  if (rootIdx > 0) {
    // Root exists but not first — move it
    const [root] = result.splice(rootIdx, 1);
    result.unshift(root);
  } else if (rootIdx === -1) {
    // Root was trimmed by limit — try to recover from full history
    const fullHistory = chatHistories.get(threadId);
    if (fullHistory) {
      const rootEntry = fullHistory.find(m => m.message_id === rootId);
      if (rootEntry) {
        result.unshift(rootEntry);
      }
    }
  }
  return result;
}

/**
 * Pre-populate user name cache from group member list.
 * Uses im.chat.members API which returns names for ALL members including cross-tenant.
 */
const _preloadedGroups = new Map(); // chatId → lastPreloadAt (ms)
const PRELOAD_TTL = 60 * 60 * 1000; // 1 hour — re-preload after this window

async function preloadGroupMembers(chatId) {
  const normalizedChatId = chatId === undefined || chatId === null ? '' : String(chatId);
  if (!normalizedChatId) return;
  const lastPreloadAt = _preloadedGroups.get(normalizedChatId);
  if (lastPreloadAt && Date.now() - lastPreloadAt < PRELOAD_TTL) return;
  try {
    const result = await listChatMembers(normalizedChatId, 'user_id');
    if (result.success && result.members) {
      const now = Date.now();
      let count = 0;
      for (const member of result.members) {
        const memberId = String(member.memberId || '');
        if (!memberId || !member.name) continue;
        const existing = userCacheMemory.get(memberId);
        // Refresh missing or expired entries so preload actually reseeds stale cache.
        if (!existing || existing.expireAt <= now) {
          userCacheMemory.set(memberId, { name: member.name, expireAt: now + SENDER_NAME_TTL });
          _userCacheDirty = true;
          count++;
        }
      }
      _preloadedGroups.set(normalizedChatId, Date.now());
      console.log(`[lark] Preloaded ${count} member names for group ${normalizedChatId}`);
    }
  } catch (err) {
    console.log(`[lark] Failed to preload group members for ${normalizedChatId}: ${err.message}`);
  }
}

/**
 * Get context with lazy load fallback.
 * If in-memory history is empty (e.g. after restart), fetch from API once.
 */
const _lazyLoadedContainers = new Set();

async function getContextWithFallback(containerId, currentMessageId, containerType = 'chat', options = {}) {
  const normalizedContainerId = containerId === undefined || containerId === null ? '' : String(containerId);
  if (!normalizedContainerId) {
    return getInMemoryContext(containerId, currentMessageId, options);
  }
  if (_lazyLoadedContainers.has(normalizedContainerId)) {
    return getInMemoryContext(normalizedContainerId, currentMessageId, options);
  }

  try {
    const limit = containerType === 'thread'
      ? (config.message?.context_messages || DEFAULT_HISTORY_LIMIT)
      : getGroupHistoryLimit(normalizedContainerId);
    const result = await listMessages(normalizedContainerId, limit, 'desc', null, null, containerType);
    let processedAll = false;
    if (result.success) {
      if (result.messages.length > 0) {
        // Sort by createTime to ensure chronological order
        const msgs = result.messages.sort((a, b) => new Date(a.createTime) - new Date(b.createTime));

        for (const msg of msgs) {
          const userName = await resolveUserName(msg.sender);
          let text = msg.content;
          if (msg.type === 'post' && typeof text === 'string') {
            try {
              const parsed = JSON.parse(text);
              const attachments = getMixedPostAttachments(parsed);
              text = extractPostBodyText(parsed, msg.id, attachments);
              if (attachments) text = appendPostMetadata(text, attachments, msg.id);
            } catch { /* use raw content */ }
          } else if (msg.type === 'interactive' && typeof text === 'string') {
            try {
              text = extractInteractiveText(JSON.parse(text));
            } catch { /* use raw content */ }
          }
          if (msg.mentions && msg.mentions.length > 0) {
            text = resolveMentions(text, msg.mentions);
          }
          recordHistoryEntry(normalizedContainerId, {
            timestamp: msg.createTime,
            message_id: msg.id,
            user_id: msg.sender,
            user_name: userName,
            text
          });
        }
        console.log(`[lark] Lazy-loaded ${msgs.length} messages for ${containerType} ${normalizedContainerId}`);
      }
      processedAll = true;
    }
    if (processedAll) {
      _lazyLoadedContainers.add(normalizedContainerId);
      return getInMemoryContext(normalizedContainerId, currentMessageId, options);
    }
  } catch (err) {
    console.log(`[lark] Lazy-load failed for ${containerType} ${normalizedContainerId}: ${err.message}`);
  }
  return getInMemoryContext(normalizedContainerId, currentMessageId, options);
}

// Resolve user_id to name (with TTL-based in-memory cache)
async function resolveUserName(userId) {
  if (userId === undefined || userId === null || userId === '') return 'unknown';
  const normalizedUserId = String(userId);

  // Recognize bot's own messages (exact open_id or app_id match)
  const { openId: botOpenId, appId: botAppId, appName: botAppName } = botIdentity;
  if (botOpenId && normalizedUserId === String(botOpenId)) return botAppName || 'bot';
  if (botAppId && normalizedUserId === String(botAppId)) return botAppName || 'bot';

  const now = Date.now();
  const cached = userCacheMemory.get(normalizedUserId);
  if (cached && cached.expireAt > now) {
    return cached.name;
  }

  try {
    const result = await getUserInfo(normalizedUserId);
    if (result.success && result.user?.name) {
      userCacheMemory.set(normalizedUserId, { name: result.user.name, expireAt: now + SENDER_NAME_TTL });
      _userCacheDirty = true;
      return result.user.name;
    }
    if (!result.success && result.code === 99991672) {
      handlePermissionError({ code: result.code, message: result.message || '' });
    }
  } catch (err) {
    const permErr = extractPermissionError(err);
    if (permErr) {
      handlePermissionError(permErr);
    } else {
      console.log(`[lark] Failed to lookup user ${normalizedUserId}: ${err.message}`);
    }
  }
  // API didn't yield a fresh name. Prefer stale cache over raw ID; fall back to ID only as last resort.
  if (cached) return cached.name;
  return normalizedUserId;
}

// Decrypt message if encrypt_key is set
function decrypt(encrypt, encryptKey) {
  if (!encryptKey) return null;
  const encryptBuffer = Buffer.from(encrypt, 'base64');
  const key = crypto.createHash('sha256').update(encryptKey).digest();
  const iv = encryptBuffer.slice(0, 16);
  const encrypted = encryptBuffer.slice(16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  let decrypted = decipher.update(encrypted, undefined, 'utf8');
  decrypted += decipher.final('utf8');
  return JSON.parse(decrypted);
}

// Log message — also records to in-memory chat history for fast context building.
async function logMessage(chatType, chatId, userId, openId, text, messageId, timestamp, mentions, threadId = null) {
  const userName = await resolveUserName(userId);
  const resolvedText = resolveMentions(text, mentions);
  let normalizedTs = timestamp || new Date().toISOString();
  if (/^\d+$/.test(normalizedTs)) {
    normalizedTs = new Date(parseInt(normalizedTs, 10)).toISOString();
  }
  const logEntry = {
    timestamp: normalizedTs,
    message_id: messageId,
    user_id: userId,
    open_id: openId,
    user_name: userName,
    text: resolvedText
  };
  const logLine = JSON.stringify(logEntry) + '\n';

  // File log for audit — per thread when applicable
  const logId = chatType === 'p2p' ? userId : chatId;
  const safeLogId = String(logId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeThreadId = threadId ? String(threadId).replace(/[^a-zA-Z0-9_-]/g, '_') : null;
  const logFileName = safeThreadId ? `${safeLogId}_t_${safeThreadId}.log` : `${safeLogId}.log`;
  const logFile = path.resolve(LOGS_DIR, logFileName);
  if (!logFile.startsWith(path.resolve(LOGS_DIR) + path.sep)) {
    console.error(`[lark] Log path escapes LOGS_DIR: ${logFile}`);
    return;
  }
  try {
    fs.appendFileSync(logFile, logLine);
  } catch (err) {
    console.error(`[lark] Failed to write log: ${err.message}`);
  }

  // In-memory history for context (group chats and threads)
  // Thread messages go to thread history only (context isolation)
  if (threadId) {
    recordHistoryEntry(threadId, logEntry);
  } else if (chatType === 'group') {
    recordHistoryEntry(chatId, logEntry);
  }

  console.log(`[lark] Logged: [${userName}] ${(resolvedText || '').substring(0, 30)}...`);
}

// Get group context messages (with API fallback after restart)
async function getGroupContext(chatId, currentMessageId) {
  const normalizedChatId = chatId === undefined || chatId === null ? '' : String(chatId);
  const lastHandledMessageId = groupCursors[normalizedChatId] || null;
  return getContextWithFallback(normalizedChatId, currentMessageId, 'chat', {
    afterMessageId: lastHandledMessageId
  });
}

function updateCursor(chatId, messageId) {
  const normalizedChatId = chatId === undefined || chatId === null ? '' : String(chatId);
  groupCursors[normalizedChatId] = messageId;
  if (!saveCursors(groupCursors)) {
    console.log('[lark] Cursor persistence failed');
  }
}

// ============================================================
// Group policy helpers
// ============================================================

function resolveGroupConfig(chatId) {
  const groups = config.groups || {};
  return groups[chatId];
}

function isGroupAllowed(chatId) {
  const normalizedChatId = chatId === undefined || chatId === null ? '' : String(chatId);
  const groupPolicy = config.groupPolicy || 'allowlist';

  if (groupPolicy === 'disabled') return false;
  if (groupPolicy === 'open') return true;

  const groupConfig = resolveGroupConfig(normalizedChatId);
  if (groupConfig) return true;

  // Backward compat: check legacy arrays
  const legacyAllowed = (config.allowed_groups || []).some(g => String(g.chat_id) === normalizedChatId);
  const legacySmart = (config.smart_groups || []).some(g => String(g.chat_id) === normalizedChatId);
  if (legacyAllowed || legacySmart) return true;

  return false;
}

function isSmartGroup(chatId) {
  const normalizedChatId = chatId === undefined || chatId === null ? '' : String(chatId);
  if ((config.groupPolicy || 'allowlist') === 'disabled') return false;
  const groupConfig = resolveGroupConfig(normalizedChatId);
  if (groupConfig) {
    return groupConfig.mode === 'smart' || groupConfig.requireMention === false;
  }
  return (config.smart_groups || []).some(g => String(g.chat_id) === normalizedChatId);
}

function isSenderAllowedInGroup(chatId, senderUserId, senderOpenId) {
  const groupConfig = resolveGroupConfig(chatId);
  if (!groupConfig?.allowFrom || groupConfig.allowFrom.length === 0) {
    return true;
  }
  const allowed = groupConfig.allowFrom.map(s => String(s).toLowerCase());
  const normalizedSenderUserId = senderUserId === undefined || senderUserId === null ? '' : String(senderUserId).toLowerCase();
  const normalizedSenderOpenId = senderOpenId === undefined || senderOpenId === null ? '' : String(senderOpenId).toLowerCase();
  if (allowed.includes('*')) return true;
  if (normalizedSenderUserId && allowed.includes(normalizedSenderUserId)) return true;
  if (normalizedSenderOpenId && allowed.includes(normalizedSenderOpenId)) return true;
  return false;
}

function getGroupHistoryLimit(chatId) {
  const groupConfig = resolveGroupConfig(chatId);
  return groupConfig?.historyLimit || config.message?.context_messages || DEFAULT_HISTORY_LIMIT;
}

function getGroupName(chatId) {
  const groupConfig = resolveGroupConfig(chatId);
  if (groupConfig?.name) return groupConfig.name;
  const legacyAllowed = (config.allowed_groups || []).find(g => String(g.chat_id) === String(chatId));
  if (legacyAllowed?.name) return legacyAllowed.name;
  const legacySmart = (config.smart_groups || []).find(g => String(g.chat_id) === String(chatId));
  if (legacySmart?.name) return legacySmart.name;
  return String(chatId || 'unknown');
}

/**
 * Resolve @_user_N placeholders in message text to real names.
 */
function resolveMentions(text, mentions, { stripBot = false, botOpenId: botId } = {}) {
  if (!text || !mentions || !Array.isArray(mentions) || mentions.length === 0) return text;

  const normalizedBotId = botId === undefined || botId === null ? '' : String(botId);
  let resolved = text;
  for (const m of mentions) {
    if (!m.key) continue;
    const isBotMention = normalizedBotId && (
      String(m.id?.open_id || '') === normalizedBotId ||
      String(m.id?.app_id || '') === normalizedBotId
    );
    if (stripBot && isBotMention) {
      resolved = resolved.replace(new RegExp(m.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*', 'g'), '');
    } else if (m.name) {
      resolved = resolved.replace(m.key, `@${m.name}`);
    }
  }
  return resolved.trim();
}

/**
 * Parse the msg_type/body.content of a single Lark message item (as returned by
 * `im.message.get`) into display text, resolving mentions if present.
 */
function parseMessageItemText(msg, fallbackMessageId) {
  const messageId = msg.message_id || fallbackMessageId;
  // body.content is not guaranteed to be JSON for every msg_type — a nested
  // forward-of-a-forward has come back from cross-tenant sources as a bare
  // "Merged and Forwarded Message" string rather than a JSON payload.
  let content;
  try {
    content = JSON.parse(msg.body?.content || '{}');
  } catch {
    content = {};
  }
  let text;
  if (msg.msg_type === 'text') {
    text = content.text || '';
  } else if (msg.msg_type === 'post') {
    const attachments = getMixedPostAttachments(content);
    text = extractPostBodyText(content, messageId, attachments);
    if (attachments) text = appendPostMetadata(text, attachments, messageId);
  } else if (msg.msg_type === 'interactive') {
    text = extractInteractiveText(content);
  } else if (msg.msg_type === 'file') {
    text = `[file: ${content.file_name || 'unknown'}, file_key: ${content.file_key}, msg_id: ${messageId}]`;
  } else if (msg.msg_type === 'image') {
    text = `[image, image_key: ${content.image_key}, msg_id: ${messageId}]`;
  } else if (msg.msg_type === 'audio') {
    text = `[audio, file_key: ${content.file_key}, msg_id: ${messageId}]`;
  } else if (msg.msg_type === 'media') {
    text = `[media: ${content.file_name || 'video'}, file_key: ${content.file_key}, msg_id: ${messageId}]`;
  } else if (msg.msg_type === 'sticker') {
    text = `[sticker, file_key: ${content.file_key || 'unknown'}]`;
  } else if (msg.msg_type === 'merge_forward') {
    text = '[nested merge_forward message]';
  } else {
    text = `[${msg.msg_type} message]`;
  }
  if (msg.mentions && msg.mentions.length > 0) {
    text = resolveMentions(text, msg.mentions);
  }
  return text;
}

/**
 * Fetch content of a quoted/replied message (best-effort).
 */
async function fetchQuotedMessage(messageId) {
  try {
    const { getClient } = await import('./lib/client.js');
    const client = getClient();
    const res = await client.im.message.get({
      path: { message_id: messageId },
      // Request the ORIGINAL card JSON for interactive cards (the Schema 2.0
      // card as sent, with `body.elements[...]`). Without this param the API
      // returns the transformed/rendered form whose top-level `elements[]` has
      // dropped the markdown body; with it, extractInteractiveText can read
      // body.elements directly. (The API does NOT resolve cards to plain text —
      // it returns the original card JSON, which happens to carry body.elements.)
      params: { card_msg_content_type: 'user_card_content', user_id_type: 'user_id' },
    });
    if (res.code === 0 && res.data?.items?.[0]) {
      const msg = res.data.items[0];
      const senderName = await resolveUserName(msg.sender?.id);
      const text = parseMessageItemText(msg, messageId);
      return { sender: senderName, text };
    }
  } catch (err) {
    console.log(`[lark] Failed to fetch quoted message ${messageId}: ${err.message}`);
  }
  return null;
}

/**
 * Fetch and flatten a merge_forward (合并转发) message's child messages.
 * `im.message.get` on a merge_forward message_id returns the forward wrapper
 * itself as one item plus every forwarded message (already flattened across
 * forward levels) as the remaining items — no recursive fetch needed.
 */
async function fetchMergeForwardContent(messageId) {
  try {
    const { getClient } = await import('./lib/client.js');
    const client = getClient();
    const res = await client.im.message.get({
      path: { message_id: messageId },
      // user_id_type: match the sender-id namespace used everywhere else
      // (webhook events' sender_id.user_id, and the group-member preload
      // cache keyed by user_id) — without this the API defaults to open_id,
      // which never hits that cache even for senders whose name is known.
      // card_msg_content_type: request the original Schema 2.0 card JSON
      // (with body.elements) for any interactive/card child messages — same
      // param fetchQuotedMessage already uses; without it a forwarded card
      // degrades to the generic "[interactive message]" fallback.
      params: { user_id_type: 'user_id', card_msg_content_type: 'user_card_content' },
    });
    const items = (res.data?.items || []).filter((item) => item.message_id !== messageId);
    if (items.length === 0) return '[merge_forward message, no child messages]';

    const lines = [];
    for (const item of items) {
      const senderName = await resolveUserName(item.sender?.id);
      lines.push(`${senderName}: ${parseMessageItemText(item, item.message_id)}`);
    }
    return `[Forwarded conversation]\n${lines.join('\n')}`;
  } catch (err) {
    console.log(`[lark] Failed to fetch merge_forward content ${messageId}: ${err.message}`);
    return '[merge_forward message, failed to fetch content]';
  }
}

/**
 * Format message for C4 using XML-structured tags.
 */
function escapeXml(text) {
  if (text === undefined || text === null) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&apos;')
    .replace(/"/g, '&quot;');
}

function formatMessage(
  chatType,
  userName,
  text,
  contextMessages = [],
  mediaPath = null,
  { quotedContent, threadContext, threadRootId, groupName, smartHint, delayNotice } = {}
) {
  const prefix = chatType === 'p2p'
    ? '[Lark DM]'
    : `[Lark GROUP:${escapeXml(groupName || 'unknown')}]`;
  const safeUserName = escapeXml(userName);
  const safeText = escapeXml(delayNotice ? [delayNotice, text].filter(Boolean).join(' ') : text);
  let parts = [`${prefix}\n`];

  if (threadContext && threadContext.length > 0) {
    const lines = [];
    for (const m of threadContext) {
      const line = `[${escapeXml(m.user_name || m.user_id)}]: ${escapeXml(m.text)}`;
      if (threadRootId && m.message_id === threadRootId) {
        lines.push(`<thread-root>\n${line}\n</thread-root>`);
      } else {
        lines.push(line);
      }
    }
    parts.push(`<thread-context>\n${lines.join('\n')}\n</thread-context>\n\n`);
  } else if (contextMessages.length > 0) {
    const contextLines = contextMessages
      .map(m => `[${escapeXml(m.user_name || m.user_id)}]: ${escapeXml(m.text)}`)
      .join('\n');
    parts.push(`<group-context>\n${contextLines}\n</group-context>\n\n`);
  }

  if (quotedContent && !threadContext) {
    const sender = escapeXml(quotedContent.sender || 'unknown');
    const quoted = escapeXml(quotedContent.text || '');
    parts.push(`<replying-to>\n[${sender}]: ${quoted}\n</replying-to>\n\n`);
  }

  if (smartHint) {
    parts.push(`<smart-mode>
Decide whether to respond. Reply with exactly [SKIP] when a response is unnecessary.
</smart-mode>\n\n`);
  }

  parts.push(`<current-message>\n${safeUserName} said: ${safeText}\n</current-message>`);

  let message = parts.join('');

  if (mediaPath) {
    message += ` ---- file: ${escapeXml(mediaPath)}`;
  }

  return message;
}

/**
 * Extract text from a Lark post (rich text) message.
 */
function extractPostText(paragraphs, messageId) {
  const imageKeys = [];
  const lines = [];

  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) continue;
    const parts = [];

    for (const el of paragraph) {
      switch (el.tag) {
        case 'text':
          parts.push(el.text || '');
          break;
        case 'at':
          parts.push(`@${el.user_name || el.user_id || 'unknown'}`);
          break;
        case 'a':
          if (el.href) {
            parts.push(`${el.text || ''}(${el.href})`);
          } else {
            parts.push(el.text || '');
          }
          break;
        case 'img':
          if (el.image_key) {
            imageKeys.push(el.image_key);
            parts.push(`[image, image_key: ${el.image_key}, msg_id: ${messageId}]`);
          }
          break;
        case 'media':
          parts.push(`[media, file_key: ${el.file_key || 'unknown'}, msg_id: ${messageId}]`);
          break;
        case 'emotion':
          parts.push(el.emoji_type ? `[${el.emoji_type}]` : '');
          break;
        default:
          if (el.text) parts.push(el.text);
          break;
      }
    }

    lines.push(parts.join(''));
  }

  return { text: lines.join('\n'), imageKeys };
}

function extractPostBodyText(content, messageId, attachments) {
  if (!attachments) return extractPostText(content.content || [], messageId).text;

  // Mixed posts render images in the attachment list so they share its cap.
  const paragraphs = Array.isArray(content.content) ? content.content : [];
  const textParagraphs = paragraphs.map(paragraph => Array.isArray(paragraph)
    ? paragraph.filter(element => element && element.tag !== 'img')
    : paragraph);
  return extractPostText(textParagraphs, messageId).text;
}

function appendPostMetadata(text, attachments, messageId) {
  const lines = describePostAttachments(attachments, messageId);
  return [text, ...lines].filter(Boolean).join('\n');
}

function downloadPostAttachments(messageId, items, mode) {
  const timestamp = new Date().getTime();
  // Different messages can begin downloading in the same millisecond.
  const messageSuffix = crypto.createHash('sha256').update(messageId).digest('hex').slice(0, 16);
  return processPostAttachments({
    messageId,
    items,
    mode,
    buildPath: (fileName, index) => buildSafeDownloadPath(MEDIA_DIR, `lark-${timestamp}-${index}-${messageSuffix}-`, fileName),
    download: (id, item, localPath) => item.type === 'image'
      ? downloadImage(id, item.key, localPath)
      : downloadFile(id, item.key, localPath),
    onFailure: (item, reason) => console.error(`[lark] Post ${item.type} download failed:`, reason),
  });
}

// Extract content from Lark message
// Returns imageKeys as array (all images from post messages, or single image)
async function extractMessageContent(message) {
  const msgType = message.message_type;
  let content;
  try {
    content = JSON.parse(message.content || '{}');
  } catch {
    console.error(`[lark] Failed to parse message content: ${String(message.content).slice(0, 100)}`);
    content = {};
  }

  switch (msgType) {
    case 'text':
      return { text: content.text || '', imageKeys: [], fileKey: null, fileName: null };
    case 'post': {
      const attachments = getMixedPostAttachments(content);
      if (attachments) {
        const text = extractPostBodyText(content, message.message_id, attachments);
        const fullText = content.title ? `[${content.title}] ${text}` : text;
        return { text: fullText, imageKeys: [], fileKey: null, fileName: null, attachments };
      }
      if (content.content) {
        const { text, imageKeys } = extractPostText(content.content, message.message_id);
        const fullText = content.title ? `[${content.title}] ${text}` : text;
        return { text: fullText, imageKeys, fileKey: null, fileName: null };
      }
      return { text: '', imageKeys: [], fileKey: null, fileName: null };
    }
    case 'image':
      return { text: '', imageKeys: content.image_key ? [content.image_key] : [], fileKey: null, fileName: null };
    case 'file':
      return { text: '', imageKeys: [], fileKey: content.file_key, fileName: content.file_name || 'unknown', audioKey: null };
    case 'audio':
      return { text: '', imageKeys: [], fileKey: null, fileName: null, audioKey: content.file_key || null };
    case 'media':
      return { text: `[media: ${content.file_name || 'video'}, file_key: ${content.file_key || 'unknown'}, msg_id: ${message.message_id}]`, imageKeys: [], fileKey: null, fileName: null, audioKey: null };
    case 'sticker':
      return { text: `[sticker, file_key: ${content.file_key || 'unknown'}]`, imageKeys: [], fileKey: null, fileName: null, audioKey: null };
    case 'interactive':
      return { text: extractInteractiveText(content), imageKeys: [], fileKey: null, fileName: null, audioKey: null };
    case 'merge_forward':
      // Deliberately no remote fetch here: this runs before any DM/group
      // access gate in handleMessageEvent, and fetchMergeForwardContent is a
      // live im.message.get call to Lark that would otherwise fire (and log
      // its result) for a sender/chat that ends up rejected anyway. The
      // caller resolves deferredMergeForwardId via resolveMergeForwardText()
      // only after the relevant gate has passed.
      return { text: null, imageKeys: [], fileKey: null, fileName: null, audioKey: null, deferredMergeForwardId: message.message_id };
    default:
      return { text: `[${msgType} message]`, imageKeys: [], fileKey: null, fileName: null, audioKey: null };
  }
}

// Resolves a merge_forward's deferred remote fetch. Call only after the
// message has passed its DM/group access gate — see extractMessageContent's
// 'merge_forward' case for why the fetch itself is deferred this far.
async function resolveMergeForwardText(extracted) {
  if (!extracted.deferredMergeForwardId) return extracted.text;
  return fetchMergeForwardContent(extracted.deferredMergeForwardId);
}

// Bind owner (first private chat user)
async function bindOwner(userId, openId) {
  const userName = await resolveUserName(userId);
  const previousOwner = config.owner;
  config.owner = {
    bound: true,
    user_id: userId,
    open_id: openId,
    name: userName
  };
  if (!saveConfig(config)) {
    config.owner = previousOwner;
    console.error('[lark] Failed to persist owner binding');
    return null;
  }
  console.log(`[lark] Owner bound: ${userName} (${userId})`);
  return userName;
}

// Check if user is owner
function isOwner(userId, openId) {
  if (!config.owner?.bound) return false;
  return String(config.owner.user_id) === String(userId) || String(config.owner.open_id) === String(openId);
}

// Check DM access — uses dmPolicy + dmAllowFrom
function isDmAllowed(userId, openId) {
  if (isOwner(userId, openId)) return true;
  const policy = config.dmPolicy || 'owner';
  if (policy === 'open') return true;
  if (policy === 'owner') return false;
  // policy === 'allowlist'
  const allowFrom = (config.dmAllowFrom || []).map(String);
  const normalizedUserId = userId === undefined || userId === null ? '' : String(userId);
  const normalizedOpenId = openId === undefined || openId === null ? '' : String(openId);
  return (normalizedUserId && allowFrom.includes(normalizedUserId)) ||
    (normalizedOpenId && allowFrom.includes(normalizedOpenId));
}

const TRANSCRIBE_SCRIPT = path.join(process.env.HOME, 'zylos/bin/transcribe');
const VOICE_ENABLED = fs.existsSync(TRANSCRIBE_SCRIPT);
if (!VOICE_ENABLED) {
  console.log('[lark] Voice ASR not available (~/zylos/bin/transcribe not found) — voice messages will be rejected gracefully');
}

/**
 * Transcribe an audio file using local Whisper.
 * @param {string} audioPath - Local path to audio file
 * @returns {Promise<string>} Transcribed text
 */
function transcribeAudio(audioPath) {
  return new Promise((resolve, reject) => {
    execFile(TRANSCRIBE_SCRIPT, [audioPath], { timeout: 90000, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

/**
 * Send a C4 rejection notice into the conversation; routing lives in
 * lib/reject-notice.js (reply to parent/root, in-thread inside a topic thread).
 */
function sendRejectNotice(chatId, errMsg, { parentId, rootId, threadId, messageId }) {
  deliverRejectNotice(
    { chatId, text: errMsg, rootId, parentId, threadId, messageId },
    { replyToMessage, sendMessage },
  ).catch(e => console.error('[lark] reject reply failed:', e.message));
}

/**
 * Handle im.message.receive_v1 event.
 */
async function handleMessageEvent(event) {
  if (!event.event?.message || !event.event?.sender) {
    console.warn('[lark] Malformed message event: missing event.message or event.sender');
    return;
  }
  const message = event.event.message;
  const sender = event.event.sender;
  const mentions = message.mentions;

  const senderUserId = sender.sender_id?.user_id;
  const senderOpenId = sender.sender_id?.open_id;
  const chatId = message.chat_id;
  const messageId = message.message_id;
  const chatType = message.chat_type;
  const rootId = message.root_id || null;
  const parentId = message.parent_id || null;
  const threadId = message.thread_id || null;

  // A message Lark delivers late (re-pushed after an outage) is marked so the
  // agent does not answer it as if it were live (src/lib/delivery-delay.js).
  const delayNotice = delayedDeliveryNotice(messageSentAt(message, event.header), {
    thresholdMs: delayThresholdMs(config.message?.delayed_delivery_minutes),
  });
  if (delayNotice) console.log(`[lark] Late delivery of ${messageId}: ${delayNotice}`);

  // If the startup getBotInfo failed and no cached identity exists, the first
  // received message triggers one bounded refetch before any mention check.
  // This is the only place a message waits for the bot identity.
  await botIdentity.ensureForMessage();

  // Dedup is already checked in the webhook handler (line ~1013)

  const extracted = await extractMessageContent(message);
  let { text, imageKeys, fileKey, fileName, audioKey } = extracted;
  // A pending merge_forward has no text yet (deliberately not fetched until
  // the DM/group access gate passes below) — log a fixed marker instead of
  // real content from a sender/chat that may end up rejected anyway.
  console.log(`[lark] ${chatType} message from ${senderUserId}: ${extracted.deferredMergeForwardId ? '[merge_forward, pending access check]' : ((text || '').substring(0, 50) || '[media]')}...`);

  // Build log text with file/image metadata
  const { attachments } = extracted;
  let logText = attachments ? appendPostMetadata(text, attachments, messageId) : text;
  for (const imgKey of imageKeys) {
    const imageInfo = `[image, image_key: ${imgKey}, msg_id: ${messageId}]`;
    logText = logText ? `${logText}\n${imageInfo}` : imageInfo;
  }
  if (fileKey) {
    const fileInfo = `[file: ${fileName}, file_key: ${fileKey}, msg_id: ${messageId}]`;
    logText = logText ? `${logText}\n${fileInfo}` : fileInfo;
  }
  if (audioKey) {
    const audioInfo = `[audio, file_key: ${audioKey}, msg_id: ${messageId}]`;
    logText = logText ? `${logText}\n${audioInfo}` : audioInfo;
  }

  // Build structured endpoint with routing metadata
  const endpoint = buildEndpoint(chatId, { chatType, rootId, parentId, messageId, threadId });
  // Remember DM vs group so a bare chat id (proactive send) maps to its
  // session group without an API call (scripts/session-group.js).
  recordChatType(chatId, chatType);

  let quotedContent = null;
  let threadContext = null;

  // Private chat handling
  if (chatType === 'p2p') {
    if (!config.owner?.bound) {
      const boundOwner = await bindOwner(senderUserId, senderOpenId);
      if (!boundOwner) return;
    }

    if (!isDmAllowed(senderUserId, senderOpenId)) {
      console.log(`[lark] Private message from non-allowed user ${senderUserId} (dmPolicy=${config.dmPolicy || 'owner'}), rejecting`);
      sendMessage(chatId, "Sorry, I'm not available for private messages. Please ask my owner to grant you access.").catch(() => {});
      return;
    }

    if (extracted.deferredMergeForwardId) {
      text = await resolveMergeForwardText(extracted);
      logText = text;
    }

    await logMessage(chatType, chatId, senderUserId, senderOpenId, logText, messageId, event.header.create_time, mentions, threadId);
    addTypingIndicator(messageId);

    if (threadId) {
      threadContext = await getContextWithFallback(threadId, messageId, 'thread');
      // Pin root message first in thread context
      if (threadContext && rootId) {
        threadContext = pinRootMessage(threadContext, rootId, threadId);
      }
    } else if (parentId) {
      quotedContent = await fetchQuotedMessage(parentId);
    }

    const senderName = await resolveUserName(senderUserId);
    const cleanText = resolveMentions(text, mentions);
    const threadRootId = threadId ? rootId : null;
    const rejectReply = createRejectReply({
      removeTyping: () => removeTypingIndicator(messageId),
      deliver: (errMsg) => sendRejectNotice(chatId, errMsg, { parentId, rootId, threadId, messageId })
    });

    if (attachments) {
      const { lines, paths } = await downloadPostAttachments(messageId, attachments);
      const body = [cleanText, ...lines].filter(Boolean).join('\n');
      const msg = formatMessage('p2p', senderName, body, [], paths[0], { quotedContent, threadContext, threadRootId, delayNotice });
      sendToC4('lark', endpoint, msg, rejectReply);
      return;
    }

    if (imageKeys.length > 0) {
      const mediaPaths = [];
      for (const imgKey of imageKeys) {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const localPath = path.join(MEDIA_DIR, `lark-${timestamp}-${imgKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(-8)}.png`);
        const result = await downloadImage(messageId, imgKey, localPath);
        if (result.success) {
          mediaPaths.push(localPath);
        }
      }
      if (mediaPaths.length > 0) {
        const mediaLabel = mediaPaths.length === 1 ? '[image]' : `[${mediaPaths.length} images]`;
        const msg = formatMessage('p2p', senderName, `${mediaLabel}${cleanText ? ' ' + cleanText : ''}`, [], mediaPaths[0], { quotedContent, threadContext, threadRootId, delayNotice });
        sendToC4('lark', endpoint, msg, rejectReply);
      } else {
        const msg = formatMessage('p2p', senderName, '[image download failed]', [], null, { quotedContent, threadContext, threadRootId, delayNotice });
        sendToC4('lark', endpoint, msg, rejectReply);
      }
      return;
    }

    if (audioKey) {
      if (!VOICE_ENABLED) {
        const msg = formatMessage('p2p', senderName, '[语音转文字暂不支持，请发送文字]', [], null, { quotedContent, threadContext, threadRootId, delayNotice });
        sendToC4('lark', endpoint, msg, rejectReply);
        return;
      }
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const localPath = path.join(MEDIA_DIR, `lark-${timestamp}-audio.amr`);
      addReaction(messageId, 'Loading').catch(() => {});
      const dlResult = await downloadAudio(messageId, audioKey, localPath);
      if (!dlResult.success) {
        console.error(`[lark] Audio download failed: ${dlResult.message}`);
        removeReaction(messageId, 'Loading').catch(() => {});
        const msg = formatMessage('p2p', senderName, '[语音消息下载失败，请发送文字]', [], null, { quotedContent, threadContext, threadRootId, delayNotice });
        sendToC4('lark', endpoint, msg, rejectReply);
        return;
      }
      let transcript;
      try {
        transcript = await transcribeAudio(localPath);
      } catch (err) {
        console.error(`[lark] Audio transcription failed: ${err.message}`);
        removeReaction(messageId, 'Loading').catch(() => {});
        fs.unlink(localPath, () => {});
        const msg = formatMessage('p2p', senderName, '[语音转文字失败，请发送文字]', [], null, { quotedContent, threadContext, threadRootId, delayNotice });
        sendToC4('lark', endpoint, msg, rejectReply);
        return;
      }
      fs.unlink(localPath, () => {});
      removeReaction(messageId, 'Loading').catch(() => {});
      console.log(`[lark] Audio transcribed: "${transcript.substring(0, 60)}"`);
      const msg = formatMessage('p2p', senderName, `[Voice] ${transcript}`, [], null, { quotedContent, threadContext, threadRootId, delayNotice });
      sendToC4('lark', endpoint, msg, rejectReply);
      return;
    }

    if (fileKey) {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      let localPath;
      try {
        localPath = buildSafeDownloadPath(MEDIA_DIR, `lark-${timestamp}-`, fileName);
      } catch (err) {
        console.warn(`[lark] Invalid file path from API filename "${fileName}": ${err.message}`);
        const msg = formatMessage('p2p', senderName, `[file download failed: ${fileName}]`, [], null, { quotedContent, threadContext, threadRootId, delayNotice });
        sendToC4('lark', endpoint, msg, rejectReply);
        return;
      }
      const result = await downloadFile(messageId, fileKey, localPath);
      if (result.success) {
        const msg = formatMessage('p2p', senderName, `[file: ${fileName}]`, [], localPath, { quotedContent, threadContext, threadRootId, delayNotice });
        sendToC4('lark', endpoint, msg, rejectReply);
      } else {
        const msg = formatMessage('p2p', senderName, `[file download failed: ${fileName}]`, [], null, { quotedContent, threadContext, threadRootId, delayNotice });
        sendToC4('lark', endpoint, msg, rejectReply);
      }
      return;
    }

    const msg = formatMessage('p2p', senderName, cleanText, [], null, { quotedContent, threadContext, threadRootId, delayNotice });
    sendToC4('lark', endpoint, msg, rejectReply);
    return;
  }

  // Group chat handling
  if (chatType === 'group') {
    const mentioned = isBotMentioned(mentions, botIdentity.openId);
    const senderIsOwner = isOwner(senderUserId, senderOpenId);
    const groupPolicy = config.groupPolicy || 'allowlist';
    if (groupPolicy === 'disabled') {
      if (mentioned) {
        replyToMessage(messageId, "Sorry, group chat is currently disabled.").catch(() => {});
      }
      console.log(`[lark] Group policy disabled, ignoring group message from ${senderUserId}`);
      return;
    }
    const allowedGroup = isGroupAllowed(chatId);
    const smart = isSmartGroup(chatId);

    if (!allowedGroup && !(senderIsOwner && mentioned)) {
      if (mentioned) {
        console.log(`[lark] Group ${chatId} not allowed by policy, rejecting`);
        replyToMessage(messageId, "Sorry, I'm not available in this group.").catch(() => {});
      } else {
        console.log(`[lark] Group ${chatId} not allowed by policy, ignoring`);
      }
      return;
    }

    if (!isSenderAllowedInGroup(chatId, senderUserId, senderOpenId) && !senderIsOwner) {
      if (mentioned) {
        console.log(`[lark] Sender ${senderUserId} not in group ${chatId} allowFrom, rejecting`);
        replyToMessage(messageId, "Sorry, you don't have permission to interact with me in this group.").catch(() => {});
      } else {
        console.log(`[lark] Sender ${senderUserId} not in group ${chatId} allowFrom, ignoring`);
      }
      return;
    }

    if (extracted.deferredMergeForwardId) {
      text = await resolveMergeForwardText(extracted);
      logText = text;
    }

    if (!smart && !mentioned) {
      if (allowedGroup) {
        await logMessage(chatType, chatId, senderUserId, senderOpenId, logText, messageId, event.header.create_time, mentions, threadId);
      }
      console.log(`[lark] Group message without @mention, logged only`);
      return;
    }

    // Group user access is controlled by groupPolicy + groups config + per-group allowFrom.
    // No separate user-level whitelist for groups (dmPolicy/dmAllowFrom only applies to DMs).

    console.log(`[lark] ${smart ? 'Smart group' : 'Bot @mentioned in'} group ${chatId}`);
    // Pre-populate member names (cross-tenant users + bots) before logging and context build,
    // so resolveUserName inside logMessage can hit the cache rather than fall back to user_id.
    await preloadGroupMembers(chatId);

    await logMessage(chatType, chatId, senderUserId, senderOpenId, logText, messageId, event.header.create_time, mentions, threadId);
    const contextMessages = await getGroupContext(chatId, messageId);
    let cursorUpdated = false;
    const markCursorDelivered = () => {
      if (cursorUpdated) return;
      cursorUpdated = true;
      updateCursor(chatId, messageId);
    };

    const smartNoMention = smart && !mentioned;
    if (!smartNoMention) {
      addTypingIndicator(messageId);
    }

    if (threadId) {
      threadContext = await getContextWithFallback(threadId, messageId, 'thread');
      // Pin root message first in thread context
      if (threadContext && rootId) {
        threadContext = pinRootMessage(threadContext, rootId, threadId);
      }
    } else if (parentId) {
      quotedContent = await fetchQuotedMessage(parentId);
    }

    const senderName = await resolveUserName(senderUserId);
    const cleanText = resolveMentions(text, mentions);
    const threadRootId = threadId ? rootId : null;
    const groupName = getGroupName(chatId);
    const groupRejectReply = createRejectReply({
      removeTyping: () => removeTypingIndicator(messageId),
      onStored: markCursorDelivered,
      deliver: (errMsg) => sendRejectNotice(chatId, errMsg, { parentId, rootId, threadId, messageId })
    });

    if (attachments) {
      const { lines, paths } = await downloadPostAttachments(messageId, attachments, smartNoMention ? 'smart' : 'download');
      const body = [cleanText, ...lines].filter(Boolean).join('\n');
      const msg = formatMessage('group', senderName, body, contextMessages, paths[0], {
        quotedContent,
        threadContext,
        threadRootId,
        groupName,
        delayNotice,
        smartHint: smartNoMention,
      });
      sendToC4('lark', endpoint, msg, groupRejectReply, markCursorDelivered);
      return;
    }

    if (imageKeys.length > 0) {
      if (smartNoMention) {
        const imageMetadata = imageKeys.map(imgKey => `[image, image_key: ${imgKey}, msg_id: ${messageId}]`).join('\n');
        const smartText = cleanText ? `${cleanText}\n${imageMetadata}` : `[sent image]\n${imageMetadata}`;
        const msg = formatMessage('group', senderName, smartText, contextMessages, null, {
          quotedContent,
          threadContext,
          threadRootId,
          groupName,
          delayNotice,
          smartHint: true
        });
        sendToC4('lark', endpoint, msg, groupRejectReply, markCursorDelivered);
        return;
      }

      const mediaPaths = [];
      for (const imgKey of imageKeys) {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const localPath = path.join(MEDIA_DIR, `lark-group-${timestamp}-${imgKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(-8)}.png`);
        const result = await downloadImage(messageId, imgKey, localPath);
        if (result.success) {
          mediaPaths.push(localPath);
        }
      }
      if (mediaPaths.length > 0) {
        const mediaLabel = mediaPaths.length === 1 ? '[image]' : `[${mediaPaths.length} images]`;
        const msg = formatMessage('group', senderName, `${mediaLabel}${cleanText ? ' ' + cleanText : ''}`, contextMessages, mediaPaths[0], {
          quotedContent,
          threadContext,
          threadRootId,
          groupName,
          delayNotice,
          smartHint: false
        });
        sendToC4('lark', endpoint, msg, groupRejectReply, markCursorDelivered);
      } else {
        removeTypingIndicator(messageId);
      }
      return;
    }

    if (audioKey) {
      // In smart groups, only process audio when @mentioned
      if (smartNoMention) {
        console.log('[lark] Audio in smart group without @mention, skipping');
        return;
      }
      if (!VOICE_ENABLED) {
        const msg = formatMessage('group', senderName, '[语音转文字暂不支持，请发送文字]', contextMessages, null, {
          quotedContent,
          threadContext,
          threadRootId,
          groupName,
          delayNotice,
          smartHint: false
        });
        sendToC4('lark', endpoint, msg, groupRejectReply, markCursorDelivered);
        return;
      }
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const localPath = path.join(MEDIA_DIR, `lark-group-${timestamp}-audio.amr`);
      addReaction(messageId, 'Loading').catch(() => {});
      const dlResult = await downloadAudio(messageId, audioKey, localPath);
      if (!dlResult.success) {
        console.error(`[lark] Group audio download failed: ${dlResult.message}`);
        removeReaction(messageId, 'Loading').catch(() => {});
        removeTypingIndicator(messageId);
        return;
      }
      let transcript;
      try {
        transcript = await transcribeAudio(localPath);
      } catch (err) {
        console.error(`[lark] Group audio transcription failed: ${err.message}`);
        removeReaction(messageId, 'Loading').catch(() => {});
        removeTypingIndicator(messageId);
        fs.unlink(localPath, () => {});
        return;
      }
      fs.unlink(localPath, () => {});
      removeReaction(messageId, 'Loading').catch(() => {});
      console.log(`[lark] Group audio transcribed: "${transcript.substring(0, 60)}"`);
      const msg = formatMessage('group', senderName, `[Voice] ${transcript}`, contextMessages, null, {
        quotedContent,
        threadContext,
        threadRootId,
        groupName,
        delayNotice,
        smartHint: false
      });
      sendToC4('lark', endpoint, msg, groupRejectReply, markCursorDelivered);
      return;
    }

    if (fileKey) {
      if (smartNoMention) {
        const fileMetadata = `[file: ${fileName}, file_key: ${fileKey}, msg_id: ${messageId}]`;
        const smartText = cleanText ? `${cleanText}\n${fileMetadata}` : `[sent file]\n${fileMetadata}`;
        const msg = formatMessage('group', senderName, smartText, contextMessages, null, {
          quotedContent,
          threadContext,
          threadRootId,
          groupName,
          delayNotice,
          smartHint: true
        });
        sendToC4('lark', endpoint, msg, groupRejectReply, markCursorDelivered);
        return;
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      let localPath;
      try {
        localPath = buildSafeDownloadPath(MEDIA_DIR, `lark-group-${timestamp}-`, fileName);
      } catch (err) {
        console.warn(`[lark] Invalid file path from API filename "${fileName}": ${err.message}`);
        removeTypingIndicator(messageId);
        return;
      }
      const result = await downloadFile(messageId, fileKey, localPath);
      if (result.success) {
        const msg = formatMessage('group', senderName, `[file: ${fileName}]${cleanText ? ' ' + cleanText : ''}`, contextMessages, localPath, {
          quotedContent,
          threadContext,
          threadRootId,
          groupName,
          delayNotice,
          smartHint: false
        });
        sendToC4('lark', endpoint, msg, groupRejectReply, markCursorDelivered);
      } else {
        removeTypingIndicator(messageId);
      }
      return;
    }

    const msg = formatMessage('group', senderName, cleanText || text, contextMessages, null, {
      quotedContent,
      threadContext,
      threadRootId,
      groupName,
      delayNotice,
      smartHint: smartNoMention
    });
    sendToC4('lark', endpoint, msg, groupRejectReply, markCursorDelivered);
  }
}

// Express app
const app = express();
app.use(express.json());

// Webhook endpoint
app.post('/webhook', (req, res) => {
  console.log('[lark] Received webhook request');

  let event = req.body;

  // Handle encrypted events
  if (event.encrypt && config.bot?.encrypt_key) {
    try {
      event = decrypt(event.encrypt, config.bot.encrypt_key);
    } catch (err) {
      console.error('[lark] Decryption failed:', err.message);
      return res.status(400).json({ error: 'Decryption failed' });
    }
  }

  // Verify token (required)
  const verificationToken = config.bot?.verification_token;
  if (!verificationToken) {
    console.error('[lark] verification_token not configured — rejecting request. Set bot.verification_token in config.json.');
    return res.status(500).json({ error: 'Server misconfigured: verification_token missing' });
  }
  const eventToken = event.token || event.header?.token;
  if (eventToken !== verificationToken) {
    console.warn(`[lark] Verification token mismatch, rejecting request`);
    return res.status(403).json({ error: 'Token verification failed' });
  }

  // URL Verification Challenge
  if (event.type === 'url_verification') {
    console.log('[lark] URL verification challenge received');
    return res.json({ challenge: event.challenge });
  }

  // Respond immediately to prevent Lark retry (timeout ~15s)
  res.json({ code: 0 });

  // Handle message event asynchronously
  if (event.header?.event_type === 'im.message.receive_v1') {
    const messageId = event.event?.message?.message_id;
    if (isDuplicate(messageId)) return;

    handleMessageEvent(event).catch(err => {
      console.error(`[lark] Error handling message: ${err.message}`);
    });
  }
});

// Health check
app.get('/health', (req, res) => {
  const healthConfig = getConfig();
  const health = {
    status: 'ok',
    service: 'zylos-lark',
    domain: healthConfig.domain || 'lark',
    transport: healthConfig.transport || 'websocket',
    uptime: Math.floor(process.uptime()),
    cursors: Object.keys(groupCursors).length,
    botIdentity: botIdentity.status(),
  };
  if (healthConfig.transport === 'websocket') {
    Object.assign(health, getConnectionState());
  }
  res.json(health);
});

// Internal endpoint: record bot's outgoing messages into in-memory history
app.post('/internal/record-outgoing', (req, res) => {
  // Validate random startup token to prevent unauthorized injection
  const token = req.headers['x-internal-token'];
  if (!token || token !== INTERNAL_TOKEN) {
    return res.status(403).json({ error: 'unauthorized' });
  }
  const { chatId, threadId, text, messageId } = req.body || {};
  if (!text) return res.status(400).json({ error: 'missing text' });
  const entry = {
    timestamp: new Date().toISOString(),
    message_id: messageId || `bot_${Date.now()}`,
    user_id: botIdentity.openId || 'bot',
    user_name: botIdentity.appName || 'bot',
    text
  };
  if (threadId) {
    recordHistoryEntry(threadId, entry);
  } else if (chatId) {
    recordHistoryEntry(chatId, entry);
  }
  res.json({ ok: true });
});

let server = null;
let isShuttingDown = false;

// Graceful cleanup shared by signal shutdown and the WS watchdog restart.
// Resolves once the HTTP server is closed (or after a 2s cap). Never exits.
function gracefulCleanup() {
  // Release WebSocket connection slot first (before time-consuming cleanup)
  // Always call — stopWebSocket() is idempotent and a no-op without a client
  stopWebSocket();
  clearInterval(dedupCleanupInterval);
  clearInterval(typingCheckInterval);
  clearInterval(userCachePersistInterval);
  clearInterval(chatHistorySweepInterval);
  botIdentity.stop();
  persistUserCache();
  stopWatching();

  const clearTypingPromises = [];
  for (const [messageId, state] of activeTypingIndicators) {
    clearTimeout(state.timer);
    clearTypingPromises.push(removeReaction(messageId, state.reactionId).catch(() => {}));
  }
  activeTypingIndicators.clear();

  const closeServer = () => new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
    setTimeout(resolve, 2000).unref();
  });

  return Promise.allSettled(clearTypingPromises).then(closeServer);
}

/** Wait for pending stdout/stderr writes (PM2 log pipes) before exiting. */
function flushStdio() {
  const flush = (stream) => new Promise((resolve) => {
    try { stream.write('', () => resolve()); } catch { resolve(); }
  });
  return Promise.all([flush(process.stdout), flush(process.stderr)]);
}

// Graceful shutdown (signals / component disabled)
function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[lark] Shutting down...`);
  gracefulCleanup().finally(() => process.exit(0));
}

// Invoked by the WS half-open watchdog right before it exits non-zero so PM2
// restarts the process. The transport enforces a hard exit deadline.
async function shutdownForRestart({ reason } = {}) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[lark] Shutting down for controlled restart (reason=${reason || 'unknown'})...`);
  await gracefulCleanup();
  await flushStdio();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Running the CLI and waiting for its filesystem lock must not delay transport startup.
try {
  const setup = new Worker(new URL('../hooks/ensure-lark-cli.js', import.meta.url));
  setup.once('message', result => console.log(`[lark] lark-cli startup setup: ${result}`));
  setup.once('error', () => console.warn('[lark] lark-cli startup setup: warned (worker failed)'));
  setup.unref();
} catch {
  console.warn('[lark] lark-cli startup setup: warned (could not start worker)');
}

// Transport mode selection
const transport = config.transport || 'websocket';
if (transport !== 'websocket' && transport !== 'webhook') {
  console.error(`[lark] FATAL: invalid transport "${transport}". Must be "websocket" or "webhook".`);
  process.exit(1);
}

if (transport === 'websocket') {
  // WebSocket long connection mode — no verification_token needed
  const wsCreds = getCredentials();
  startWebSocket(config, wsCreds, handleMessageEvent, isDuplicate, { onShutdown: shutdownForRestart })
    .then(() => console.log('[lark] Transport: WebSocket long connection'))
    .catch(err => console.error(`[lark] WebSocket start error: ${err.message}`));
} else {
  // Webhook mode — verification_token required
  if (!config.bot?.verification_token) {
    console.error('[lark] FATAL: bot.verification_token is not configured.');
    console.error('[lark] Set it in ~/zylos/components/lark/config.json under bot.verification_token');
    console.error('[lark] Find it in the developer console: Event Subscriptions → Verification Token');
    process.exit(1);
  }
  console.log('[lark] Transport: Webhook');
}

// Fetch bot identity then start server
const PORT = config.webhook_port || 3457;
const MAX_LISTEN_RETRIES = 5;

async function startServerWithRetry(port, maxRetries = MAX_LISTEN_RETRIES) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const started = await new Promise((resolve, reject) => {
        const srv = app.listen(port, '127.0.0.1', () => {
          srv.off('error', onError);
          resolve(srv);
        });
        const onError = (err) => {
          srv.off('error', onError);
          reject(err);
        };
        srv.once('error', onError);
      });
      return started;
    } catch (err) {
      if (err.code === 'EADDRINUSE' && attempt < maxRetries) {
        const delay = attempt * 1000;
        console.error(`[lark] Port ${port} in use (attempt ${attempt}/${maxRetries}), retrying in ${delay}ms...`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Failed to bind port ${port} after ${maxRetries} attempts`);
}

(async () => {
  await botIdentity.fetchAtStartup();

  server = await startServerWithRetry(PORT);
  server.on('error', (err) => {
    console.error(`[lark] Server error: ${err.message}`);
  });
  console.log(`[lark] HTTP server running on 127.0.0.1:${PORT}`);
})().catch((err) => {
  console.error(`[lark] Fatal startup error: ${err.message}`);
  process.exit(1);
});
