/**
 * Configuration loader for zylos-lark
 *
 * Loads config from components/lark/config.json under the Zylos root.
 * App credentials come from the host .env or the owner-approved sandbox environment.
 * Core also projects approved variables into the sandbox .env.
 */

import fs from 'fs';
import path from 'path';

export const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(process.env.HOME, 'zylos');
export const ENV_PATH = path.join(ZYLOS_DIR, '.env');
export const MISSING_CREDENTIALS_MESSAGE = 'LARK_APP_ID and LARK_APP_SECRET are required. On the host, set them in ZYLOS_DIR/.env (default ~/zylos/.env). In the sandbox, approve both variables in sandbox env.';
export const DATA_DIR = path.join(ZYLOS_DIR, 'components', 'lark');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

// Default configuration
export const DEFAULT_CONFIG = {
  enabled: true,
  webhook_port: 3457,
  // API domain: 'lark' (international larksuite.com) or 'feishu' (China feishu.cn)
  domain: 'lark',
  // Transport mode: 'websocket' (long connection, default) or 'webhook' (HTTP)
  transport: 'websocket',
  // Optional (not defaulted here): ws_pong_timeout_sec — WebSocket half-open
  // watchdog timeout in seconds. Unset = 3 x server ping interval; 0 = disable
  // watchdog restarts (monitoring/logging stays on); values < 30 are rejected.
  // On timeout the process exits (code 75) and PM2 restarts it.
  // See src/lib/transport/websocket.js.
  // Bot settings
  bot: {
    encrypt_key: '',
    verification_token: ''
  },
  // Owner (primary partner) - auto-bound on first private chat
  owner: {
    bound: false,
    user_id: '',
    open_id: '',
    name: ''
  },
  // DM policy: 'open' (anyone can DM), 'allowlist' (only dmAllowFrom), 'owner' (owner only)
  dmPolicy: 'owner',
  // DM allowlist — user_id or open_id values (used when dmPolicy = 'allowlist')
  dmAllowFrom: [],
  // Group policy: 'open' (all groups), 'allowlist' (only configured groups), 'disabled' (no groups)
  groupPolicy: 'allowlist',
  // Per-group configuration map
  // Format: { "oc_xxx": { name, mode, requireMention, allowFrom, historyLimit } }
  // mode: "mention" (respond to @mentions) or "smart" (receive all messages)
  groups: {},
  // Legacy fields (kept for backward compatibility, migrated to groups on upgrade)
  // group_whitelist: { enabled: true },
  // allowed_groups: [],
  // smart_groups: [],
  // Proxy settings (optional)
  proxy: {
    enabled: false,
    host: '',
    port: 0
  },
  // Message settings
  message: {
    context_messages: 10,
    useMarkdownCard: true
  }
};

let config = null;
let configWatcher = null;
let configReloadTimer = null;

export function mergeConfigWithDefaults(parsed = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...parsed,
    bot: {
      ...DEFAULT_CONFIG.bot,
      ...(parsed.bot || {})
    },
    owner: {
      ...DEFAULT_CONFIG.owner,
      ...(parsed.owner || {})
    },
    proxy: {
      ...DEFAULT_CONFIG.proxy,
      ...(parsed.proxy || {})
    },
    message: {
      ...DEFAULT_CONFIG.message,
      ...(parsed.message || {})
    }
  };
}

/**
 * Load configuration from file
 */
export function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const content = fs.readFileSync(CONFIG_PATH, 'utf8');
      const parsed = JSON.parse(content);
      config = mergeConfigWithDefaults(parsed);
      // Runtime backward-compat: derive groupPolicy from legacy group_whitelist
      if (config.group_whitelist !== undefined && !('groupPolicy' in parsed)) {
        config.groupPolicy = config.group_whitelist?.enabled !== false ? 'allowlist' : 'open';
      }
      // Runtime backward-compat: derive dmPolicy for configs without explicit dmPolicy
      if (!('dmPolicy' in parsed)) {
        if (config.whitelist) {
          // Has legacy whitelist → derive from it
          const wlEnabled = config.whitelist.private_enabled ?? config.whitelist.enabled ?? false;
          config.dmPolicy = wlEnabled ? 'allowlist' : 'open';
          if (!('dmAllowFrom' in parsed)) {
            const legacyUsers = [
              ...(config.whitelist.private_users || []),
              ...(config.whitelist.group_users || [])
            ];
            if (legacyUsers.length) {
              config.dmAllowFrom = legacyUsers;
            }
          }
        } else {
          // Pre-whitelist era config → default to owner (safest default).
          // Owner binding handles bootstrap: first DM user becomes owner.
          config.dmPolicy = 'owner';
        }
      }
    } else {
      console.warn(`[lark] Config file not found: ${CONFIG_PATH}`);
      config = mergeConfigWithDefaults();
    }
  } catch (err) {
    console.error(`[lark] Failed to load config: ${err.message}`);
    config = mergeConfigWithDefaults();
  }
  return config;
}

/**
 * Get current configuration
 */
export function getConfig() {
  if (!config) {
    loadConfig();
  }
  return config;
}

/**
 * Save configuration to file
 */
export function saveConfig(newConfig) {
  const tmpPath = CONFIG_PATH + '.tmp';
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(newConfig, null, 2));
    fs.renameSync(tmpPath, CONFIG_PATH);
    config = newConfig;
    return true;
  } catch (err) {
    console.error(`[lark] Failed to save config: ${err.message}`);
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    return false;
  }
}

/**
 * Watch config file for changes
 */
export function watchConfig(onChange) {
  if (configWatcher) {
    configWatcher.close();
  }
  if (configReloadTimer) {
    clearTimeout(configReloadTimer);
    configReloadTimer = null;
  }

  const configDir = path.dirname(CONFIG_PATH);
  const configBase = path.basename(CONFIG_PATH);

  const scheduleReload = () => {
    if (configReloadTimer) clearTimeout(configReloadTimer);
    configReloadTimer = setTimeout(() => {
      configReloadTimer = null;
      if (!fs.existsSync(CONFIG_PATH)) {
        return;
      }
      console.log('[lark] Config file changed, reloading...');
      loadConfig();
      if (onChange) {
        onChange(config);
      }
    }, 100);
  };

  if (fs.existsSync(configDir)) {
    configWatcher = fs.watch(configDir, (eventType, filename) => {
      if (filename && String(filename) === configBase) {
        scheduleReload();
      }
    });
    configWatcher.on('error', (err) => {
      console.warn(`[lark] Config watcher error: ${err.message}`);
      if (configReloadTimer) {
        clearTimeout(configReloadTimer);
        configReloadTimer = null;
      }
      try {
        configWatcher.close();
      } catch {}
      configWatcher = null;
    });
  }
}

/**
 * Stop watching config file
 */
export function stopWatching() {
  if (configReloadTimer) {
    clearTimeout(configReloadTimer);
    configReloadTimer = null;
  }
  if (configWatcher) {
    configWatcher.close();
    configWatcher = null;
  }
}

/**
 * Get credentials from environment
 */
export function getCredentials() {
  return {
    app_id: process.env.LARK_APP_ID || '',
    app_secret: process.env.LARK_APP_SECRET || ''
  };
}

/**
 * Get proxy config for axios
 */
export function getProxyConfig() {
  const cfg = getConfig();
  if (cfg.proxy?.enabled && cfg.proxy?.host && cfg.proxy?.port) {
    return {
      host: cfg.proxy.host,
      port: cfg.proxy.port
    };
  }
  // Let axios use its default environment proxy handling.
  return undefined;
}
