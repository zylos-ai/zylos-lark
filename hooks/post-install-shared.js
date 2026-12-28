#!/usr/bin/env node
/**
 * Shared helpers for post-install and post-upgrade hooks.
 *
 * Verify the component-owned lark-cli and synchronize its credentials.
 * Each function throws on failure; the caller decides whether to abort.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execSync, execFileSync } from 'child_process';
import { parse as parseDotenv } from 'dotenv';
import { fileURLToPath } from 'url';
import { DATA_DIR, ENV_PATH } from '../src/lib/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LARK_CLI_ENTRY = path.resolve(__dirname, '..', 'node_modules/@larksuite/cli/scripts/run.js');
const LARK_BRAND = 'lark';
const DEFAULT_LARK_LANG = 'zh';
const LOG_PREFIX = '[zylos-lark]';

export function readCoreVersion() {
  // Core mounts the sandbox root at /zylos. A system zylos can still be on PATH.
  if (process.env.ZYLOS_DIR === '/zylos') return undefined;

  try {
    return execSync('zylos --version', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (err) {
    if (err.status === 127) {
      try {
        execSync('command -v zylos', { stdio: 'ignore' });
      } catch (lookupError) {
        if (lookupError.status === 127 || lookupError.status === 1) return undefined;
      }
    }
    return null;
  }
}

/** Verify that the dependency installed with this component can run. */
export function installLarkCliBinary(execFile = execFileSync) {
  try {
    const version = execFile(process.execPath, [LARK_CLI_ENTRY, '--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    console.log(`${LOG_PREFIX} component lark-cli: ${version}`);
  } catch (err) {
    throw new Error(`Cannot run component lark-cli at ${LARK_CLI_ENTRY}: ${err.message}`, { cause: err });
  }
}

// ---------------------------------------------------------------------------
// lark-cli config.json preservation
//
// `lark-cli config init` (non-profile mode) rewrites config.json from scratch
// as a single app with `users: []` (lark-cli v1.0.81 cmd/config/init.go
// saveInitConfig → saveAsOnlyApp). The encrypted user tokens for the same
// appId survive, only the config entries pointing at them are lost. To keep
// `lark-cli auth login` identities across install/upgrade we:
//   1. skip `config init` entirely when nothing changed (see canSkipConfigInit)
//      and lark-cli's local encrypted store still holds the app secret;
//      ZYLOS_LARK_FORCE_CLI_INIT=1 (or deleting the sync state file) forces it
//   2. otherwise snapshot the same-appId user state before init and restore
//      it afterwards (never across a different appId)
//   3. warn when a user identity present before the sync is missing after it
// ---------------------------------------------------------------------------

const SYNC_STATE_VERSION = 1;
const FORCE_INIT_ENV = 'ZYLOS_LARK_FORCE_CLI_INIT';
const LARK_CLI_KEYCHAIN_SERVICE = 'lark-cli';
const LARK_CLI_MASTER_KEY_BYTES = 32; // keychain_other.go masterKeyBytes
const LARK_CLI_MIN_ENC_BYTES = 12 + 16; // AES-GCM iv + tag
const DEFAULT_SYNC_STATE_FILE = path.join(DATA_DIR, 'lark-cli-sync.json');

// lark-cli canonical locales and their short forms (internal/i18n/lang.go).
// `config init --lang zh` is stored as "zh_cn".
const LARK_LANG_SHORT_TO_LOCALE = Object.freeze({
  zh: 'zh_cn', en: 'en_us', ja: 'ja_jp', ko: 'ko_kr', fr: 'fr_fr', de: 'de_de',
  es: 'es_es', it: 'it_it', ru: 'ru_ru', pt: 'pt_br', th: 'th_th', vi: 'vi_vn',
  id: 'id_id', ms: 'ms_my',
});
const LARK_LOCALES = new Set(Object.values(LARK_LANG_SHORT_TO_LOCALE));

/** Canonical lark-cli locale for `lang`, or null if lark-cli would not know it. */
export function normalizeLarkLang(lang) {
  if (!lang) return null;
  if (Object.hasOwn(LARK_LANG_SHORT_TO_LOCALE, lang)) return LARK_LANG_SHORT_TO_LOCALE[lang];
  return LARK_LOCALES.has(lang) ? lang : null;
}

/** lark-cli's config.json path (honours LARKSUITE_CLI_CONFIG_DIR like lark-cli). */
export function getLarkCliConfigPath(env = process.env) {
  const base = env.LARKSUITE_CLI_CONFIG_DIR || path.join(env.HOME || '', '.lark-cli');
  return path.join(base, 'config.json');
}

/**
 * Directory of lark-cli's file-based keychain on Linux
 * (internal/keychain/keychain_other.go StorageDir, lark-cli 1.0.81):
 * $LARKSUITE_CLI_DATA_DIR/lark-cli when that is an absolute path, else
 * ~/.local/share/lark-cli (XDG_DATA_HOME is not honoured by lark-cli).
 * Returns null on platforms where lark-cli uses the OS keychain
 * (macOS Keychain, Windows registry/DPAPI), which we cannot inspect offline.
 */
export function getLarkCliKeychainDir(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return null;
  const override = env.LARKSUITE_CLI_DATA_DIR;
  // eslint-disable-next-line no-control-regex
  if (override && path.isAbsolute(override) && !/[\x00-\x1f\x7f]/.test(override)) {
    return path.join(path.resolve(override), LARK_CLI_KEYCHAIN_SERVICE);
  }
  return path.join(env.HOME || '', '.local', 'share', LARK_CLI_KEYCHAIN_SERVICE);
}

/**
 * Cheap offline check that lark-cli's encrypted store still holds a secret
 * for `appId`: master.key has the exact key size lark-cli requires and
 * appsecret_<appId>.enc is at least iv+tag long. Nothing is decrypted or
 * read beyond file sizes. Returns false when it cannot be verified.
 */
function larkCliSecretStorePresent(keychainDir, appId) {
  if (!keychainDir) return false;
  const account = `appsecret:${appId}`.replace(/[^a-zA-Z0-9._-]/g, '_'); // safeFileName
  try {
    const keyStat = fs.statSync(path.join(keychainDir, 'master.key'));
    const encStat = fs.statSync(path.join(keychainDir, `${account}.enc`));
    return keyStat.isFile() && keyStat.size === LARK_CLI_MASTER_KEY_BYTES
      && encStat.isFile() && encStat.size >= LARK_CLI_MIN_ENC_BYTES;
  } catch {
    return false;
  }
}

/**
 * Read and parse a JSON file.
 * Returns { status: 'ok', data } | { status: 'missing' } | { status: 'invalid' }.
 */
function readJsonFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    return { status: err.code === 'ENOENT' ? 'missing' : 'invalid' };
  }
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { status: 'invalid' };
    return { status: 'ok', data };
  } catch {
    return { status: 'invalid' };
  }
}

/** Read lark-cli config.json; `data` is only set when it has an `apps` array. */
function readLarkCliConfig(configPath) {
  const res = readJsonFile(configPath);
  if (res.status === 'ok' && !Array.isArray(res.data.apps)) return { status: 'invalid' };
  return res;
}

/**
 * Write JSON atomically (temp file in the same dir + rename). Keeps the
 * existing file's permission bits, defaulting to 0600 for new files.
 */
function atomicWriteJson(filePath, obj, defaultMode = 0o600) {
  let mode = defaultMode;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch { /* new file */ }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', { mode });
    fs.chmodSync(tmpPath, mode); // writeFileSync's mode is subject to umask
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/** lark-cli's current app: `currentApp` (name, then appId) else apps[0]. */
function findCurrentApp(config) {
  const apps = config.apps;
  if (config.currentApp) {
    return apps.find((a) => a && a.name && a.name === config.currentApp)
      || apps.find((a) => a && a.appId === config.currentApp)
      || null;
  }
  return apps[0] || null;
}

function listUsers(config) {
  const out = [];
  if (!config) return out;
  for (const app of config.apps) {
    if (!app || !Array.isArray(app.users)) continue;
    for (const u of app.users) {
      if (u && u.userOpenId) out.push({ appId: app.appId, userOpenId: u.userOpenId, userName: u.userName || '' });
    }
  }
  return out;
}

function hmacSecret(salt, secret) {
  return crypto.createHmac('sha256', Buffer.from(salt, 'hex')).update(secret, 'utf-8').digest('hex');
}

function secretMatchesState(state, secret) {
  if (!state || typeof state.salt !== 'string' || typeof state.secretHmac !== 'string') return false;
  const expected = Buffer.from(state.secretHmac, 'hex');
  const actual = Buffer.from(hmacSecret(state.salt, secret), 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/**
 * Decide whether `lark-cli config init` can be skipped: lark-cli's current
 * app already has the same appId / brand / lang, its secret points at the
 * keychain entry for that appId, the .env secret matches the one we
 * last pushed (compared via a salted HMAC kept in our own state file —
 * lark-cli offers no offline command that resolves the stored secret, and
 * we do not decrypt its keychain), and lark-cli's encrypted store still has
 * the master key and the secret file for this appId. A secret changed by
 * hand via `lark-cli config init` for the same appId is NOT detected; use
 * ZYLOS_LARK_FORCE_CLI_INIT=1 for that.
 */
function canSkipConfigInit({ config, state, appId, appSecret, brand, lang, keychainDir }) {
  if (!config) return false;
  const app = findCurrentApp(config);
  if (!app || app.appId !== appId || app.brand !== brand) return false;
  const wantLang = normalizeLarkLang(lang);
  if (!wantLang || app.lang !== wantLang) return false;
  const ref = app.appSecret;
  if (!ref || typeof ref !== 'object' || ref.source !== 'keychain' || ref.id !== `appsecret:${appId}`) {
    return false;
  }
  if (!state || state.version !== SYNC_STATE_VERSION || state.appId !== appId || state.brand !== brand) {
    return false;
  }
  if (!secretMatchesState(state, appSecret)) return false;
  return larkCliSecretStorePresent(keychainDir, appId);
}

/**
 * Capture state that `config init` drops but that belongs to the same app:
 * users, per-app defaultAs / strictMode, and workspace-level policies.
 */
function snapshotPreservedState(config, appId) {
  if (!config) return null;
  const app = config.apps.find((a) => a && a.appId === appId) || null;
  return {
    users: app && Array.isArray(app.users) ? app.users.filter((u) => u && u.userOpenId) : [],
    appFields: app
      ? Object.fromEntries(['defaultAs', 'strictMode'].filter((k) => app[k] !== undefined).map((k) => [k, app[k]]))
      : {},
    topFields: Object.fromEntries(
      ['strictMode', 'riskControl'].filter((k) => config[k] !== undefined).map((k) => [k, config[k]])
    ),
  };
}

/**
 * Merge the snapshot back into the freshly initialised config. Users are
 * only restored into the entry with the same appId. Returns the number of
 * restored users (0 when nothing needed to be restored).
 */
function restorePreservedState(configPath, snapshot, appId) {
  const res = readLarkCliConfig(configPath);
  if (res.status !== 'ok') {
    console.warn(`${LOG_PREFIX} lark-cli config.json unreadable after config init; cannot restore user list`);
    return 0;
  }
  const config = res.data;
  const app = config.apps.find((a) => a && a.appId === appId);
  if (!app) {
    console.warn(`${LOG_PREFIX} app ${appId} missing from lark-cli config.json after config init; cannot restore user list`);
    return 0;
  }
  let changed = false;
  const existingUsers = Array.isArray(app.users) ? app.users : [];
  const seen = new Set(existingUsers.map((u) => u && u.userOpenId));
  const toAdd = snapshot.users.filter((u) => !seen.has(u.userOpenId));
  if (toAdd.length > 0 || !Array.isArray(app.users)) {
    app.users = [...existingUsers, ...toAdd];
    changed = true;
  }
  for (const [k, v] of Object.entries(snapshot.appFields)) {
    if (app[k] === undefined) { app[k] = v; changed = true; }
  }
  for (const [k, v] of Object.entries(snapshot.topFields)) {
    if (config[k] === undefined) { config[k] = v; changed = true; }
  }
  if (!changed) return 0;
  atomicWriteJson(configPath, config);
  return toAdd.length;
}

function writeSyncState(stateFile, { appId, brand, appSecret }) {
  const salt = crypto.randomBytes(16).toString('hex');
  atomicWriteJson(stateFile, {
    version: SYNC_STATE_VERSION,
    appId,
    brand,
    salt,
    secretHmac: hmacSecret(salt, appSecret),
  }, 0o600);
  fs.chmodSync(stateFile, 0o600);
}

function readLarkCliCredentials({ appId, appSecret, lang, envFile = ENV_PATH } = {}) {
  if (fs.existsSync(envFile)) {
    const parsed = parseDotenv(fs.readFileSync(envFile));
    appId = appId || parsed.LARK_APP_ID;
    appSecret = appSecret || parsed.LARK_APP_SECRET;
    lang = lang || parsed.LARK_LANG;
  }
  appId = appId || process.env.LARK_APP_ID;
  appSecret = appSecret || process.env.LARK_APP_SECRET;
  lang = lang || process.env.LARK_LANG || DEFAULT_LARK_LANG;

  return { appId, appSecret, lang };
}

/**
 * Push LARK_APP_ID / LARK_APP_SECRET into lark-cli's keychain by delegating
 * to `lark-cli config init --app-secret-stdin`. The Go binary already
 * implements all the AES-256-GCM keychain writing logic; calling it
 * removes ~1000 lines of duplicate code and eliminates the risk of
 * schema drift between our copy and lark-cli's source of truth.
 *
 * Prerequisite: the component lark-cli dependency must be installed — call installLarkCliBinary()
 * before this function.
 *
 * Resolution order (first non-empty wins per field):
 *   appId / appSecret:
 *     1. opts.appId / opts.appSecret
 *     2. ZYLOS_DIR/.env (default ~/zylos/.env, without changing process.env)
 *     3. process.env.LARK_APP_ID / LARK_APP_SECRET
 *   lang:
 *     1. opts.lang
 *     2. ZYLOS_DIR/.env  LARK_LANG
 *     3. process.env.LARK_LANG
 *     4. fallback 'zh'
 *
 * If appId or appSecret cannot be resolved, logs a warning and returns
 * {skipped: true, reason: 'credentials_missing'} — does NOT throw, so the
 * hook can keep going (subdirs, sub-skill install, etc.). The user can add
 * credentials to .env later and re-run the hook to complete the sync.
 *
 * `config init` is skipped when lark-cli is already configured with the
 * same appId / brand / lang and the same secret (see canSkipConfigInit).
 * When it does run, users logged in via `lark-cli auth login` for the same
 * appId are restored afterwards, and any user identity that is still lost
 * is reported with a warning.
 *
 * Force a full re-sync (e.g. the lark-cli secret was changed by hand or its
 * encrypted store was damaged in a way the offline check cannot detect) with
 * ZYLOS_LARK_FORCE_CLI_INIT=1 or by deleting the sync state file
 * (~/zylos/components/lark/lark-cli-sync.json). Users are still preserved.
 *
 * Throws only if `lark-cli config init` itself fails (non-zero exit).
 * Failures while preserving users or writing the sync state only warn.
 *
 * Secret is piped via stdin so it never appears in the process listing,
 * and it is never logged. Test seams: opts.execFile, opts.configPath,
 * opts.stateFile, opts.keychainDir, opts.env.
 */
export function syncCredentialsToLarkCli(opts = {}) {
  const {
    execFile = execFileSync,
    configPath = getLarkCliConfigPath(),
    stateFile = DEFAULT_SYNC_STATE_FILE,
    keychainDir = getLarkCliKeychainDir(),
    env = process.env,
  } = opts;
  const forceInit = env[FORCE_INIT_ENV] === '1';

  const { appId, appSecret, lang } = readLarkCliCredentials(opts);

  if (!appId || !appSecret) {
    console.warn(
      `${LOG_PREFIX} LARK_APP_ID or LARK_APP_SECRET is missing. Skipping lark-cli keychain sync. ` +
      'On the host, set the variables in ZYLOS_DIR/.env (default ~/zylos/.env) and rerun the sync. ' +
      'On a fresh sandbox install, credential sync waits for owner approval of sandbox env. ' +
      'After approval, the service can authenticate and a later upgrade or sync rerun can read the credentials.'
    );
    return { skipped: true, reason: 'credentials_missing' };
  }

  const result = {
    appId,
    brand: LARK_BRAND,
    lang,
    configPath,
    keychainID: `appsecret:${appId}`,
    initSkipped: false,
    restoredUsers: 0,
    lostUsers: [],
  };

  const before = readLarkCliConfig(configPath);
  const beforeConfig = before.status === 'ok' ? before.data : null;
  const stateRes = readJsonFile(stateFile);
  const state = stateRes.status === 'ok' ? stateRes.data : null;

  if (forceInit) {
    console.log(`${LOG_PREFIX} ${FORCE_INIT_ENV}=1 set; forcing lark-cli config init`);
  } else if (canSkipConfigInit({
    config: beforeConfig, state, appId, appSecret, brand: LARK_BRAND, lang, keychainDir,
  })) {
    console.log(
      `${LOG_PREFIX} lark-cli already configured for this app (brand=${LARK_BRAND}, lang=${lang}); ` +
      `skipping config init. To force a re-sync, re-run with ${FORCE_INIT_ENV}=1 ` +
      `or delete ${stateFile}.`
    );
    result.initSkipped = true;
    return result;
  }

  const snapshot = snapshotPreservedState(beforeConfig, appId);

  // lark-cli saves config.json *before* probing the app against the server
  // (cmd/config/init.go runProbe), so a non-zero exit can still have wiped
  // the user list: restore in both cases, then rethrow.
  let initError = null;
  try {
    execFile(process.execPath, [
      LARK_CLI_ENTRY,
      'config', 'init',
      '--app-id', appId,
      '--app-secret-stdin',
      '--brand', LARK_BRAND,
      '--lang', lang,
    ], {
      input: appSecret + '\n',
      stdio: ['pipe', 'inherit', 'inherit'],
    });
  } catch (err) {
    initError = err;
  }

  if (snapshot) {
    try {
      result.restoredUsers = restorePreservedState(configPath, snapshot, appId);
      if (result.restoredUsers > 0) {
        console.log(`${LOG_PREFIX} restored ${result.restoredUsers} lark-cli logged-in user(s) after config init`);
      }
    } catch (err) {
      console.warn(`${LOG_PREFIX} failed to restore lark-cli user list after config init: ${err.message}`);
    }
  }

  if (initError) throw initError;

  console.log(`${LOG_PREFIX} synced App credentials to lark-cli (brand=${LARK_BRAND}, lang=${lang})`);

  try {
    writeSyncState(stateFile, { appId, brand: LARK_BRAND, appSecret });
  } catch (err) {
    console.warn(`${LOG_PREFIX} failed to record lark-cli sync state (next run will re-init): ${err.message}`);
  }

  const after = readLarkCliConfig(configPath);
  const afterKeys = new Set(
    listUsers(after.status === 'ok' ? after.data : null).map((u) => `${u.appId}\u0000${u.userOpenId}`)
  );
  result.lostUsers = listUsers(beforeConfig).filter((u) => !afterKeys.has(`${u.appId}\u0000${u.userOpenId}`));
  for (const u of result.lostUsers) {
    const why = u.appId === appId
      ? 'could not be restored'
      : `belonged to a different app (${u.appId}) than LARK_APP_ID and cannot be carried over`;
    console.warn(
      `${LOG_PREFIX} WARNING: lark-cli user identity ${u.userName || '(unnamed)'} (${u.userOpenId}) ` +
      `is no longer configured after credential sync: it ${why}. ` +
      `Re-authorize with 'lark-cli auth login' if user identity is still needed.`
    );
  }

  return result;
}

const STARTUP_TIMEOUT_MS = 30_000;
const STALE_LOCK_MS = 60_000;

/** Only initialize a missing profile in the current CLI home. Run outside the service event loop. */
export function ensureLarkCliConfigured({ execFile = execFileSync, timeoutMs = STARTUP_TIMEOUT_MS } = {}) {
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.max(0, deadline - performance.now());
  const warn = reason => {
    console.warn(`${LOG_PREFIX} lark-cli startup setup: ${reason}`);
    return 'warned';
  };
  const runCli = (file, args, options) => {
    const budgetMs = remaining();
    if (budgetMs <= 0) throw new Error('startup deadline reached');
    // The npm CLI entry starts a subprocess. timeout bounds the entire command group.
    return execFile('/usr/bin/timeout', ['--signal=KILL', `${budgetMs / 1000}s`, file, ...args], {
      ...options, stdio: ['pipe', 'ignore', 'ignore'],
    });
  };

  try {
    const credentials = readLarkCliCredentials();
    const { appId, appSecret, lang } = credentials;
    if (!appId || !appSecret) {
      console.warn(`${LOG_PREFIX} lark-cli startup setup skipped because app credentials are missing`);
      return 'skipped';
    }

    const configPath = path.resolve(getLarkCliConfigPath());
    const directory = path.dirname(configPath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirFd = fs.openSync(directory, 'r');
    const lockPath = path.join(directory, '.zylos-lark-cli-startup.lock');
    try {
      // Keep the directory lock until the CLI exits. Serializes orphan takeover
      // and config writes even when both components share the Host CLI home.
      execFileSync('/usr/bin/flock', ['-x', '-w', String(remaining() / 1000), '3'], {
        stdio: ['ignore', 'ignore', 'ignore', dirFd],
      });
      if (!remaining()) return warn('timed out waiting for the configuration lock');
      const lock = fs.lstatSync(lockPath, { throwIfNoEntry: false });
      if (lock) {
        if (Date.now() - lock.mtimeMs <= STALE_LOCK_MS) return warn('a previous startup lock still exists');
        fs.unlinkSync(lockPath);
      }
      const lockFd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, time: Date.now() }) + '\n');
        const config = readLarkCliConfig(configPath);
        if (config.status === 'invalid') return warn('existing configuration is unreadable. See SKILL.md for recovery.');
        const apps = config.data?.apps ?? [];
        const app = apps.find(candidate => candidate && (!candidate.name || candidate.name === 'lark'));
        if (app) {
          if (app.appId === appId && larkCliSecretStorePresent(getLarkCliKeychainDir(), appId)) {
            return 'present';
          }
          return warn('the existing profile has a different app ID or missing keychain files. See the lark-cli credentials section in SKILL.md to resync manually.');
        }
        // The CLI keychain stores app secrets by app ID across profiles.
        if (apps.some(candidate => candidate?.appId === appId)) {
          return warn('another profile already uses this app ID');
        }
        if (apps.length > 0) {
          runCli(process.execPath, [
            LARK_CLI_ENTRY, 'profile', 'add', '--name', 'lark',
            '--app-id', appId, '--app-secret-stdin', '--brand', LARK_BRAND, '--lang', lang, '--use',
          ], { input: appSecret + '\n' });
        } else {
          syncCredentialsToLarkCli({ ...credentials, execFile: runCli });
        }
        return 'filled';
      } finally {
        fs.closeSync(lockFd);
        fs.unlinkSync(lockPath);
      }
    } finally {
      fs.closeSync(dirFd);
    }
  } catch (error) {
    // Child errors may include unsanitized CLI output.
    const timedOut = !remaining() || error?.signal === 'SIGKILL' || error?.status === 137;
    return warn(timedOut ? 'configuration timed out' : 'configuration could not be initialized');
  }
}
