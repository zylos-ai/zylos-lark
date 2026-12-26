#!/usr/bin/env node
/**
 * Post-install hook for zylos-lark
 *
 * Called during installation (both terminal and JSON/Claude modes).
 * Terminal mode (stdio: inherit): runs interactive prompts for optional config.
 * JSON mode (stdio: pipe): runs silently, skips interactive prompts.
 *
 * This hook handles lark-specific setup:
 * - Create subdirectories (logs, media)
 * - Create default config.json
 * - Install lark-cli binary (npm install -g @larksuite/cli) if missing
 * - Install 20+ lark-cli sub-skills into references/ if missing
 * - Sync App credentials from the Zylos .env into lark-cli's keychain
 * - Prompt for verification token (terminal mode only, webhook transport only;
 *   the default websocket transport does not use it)
 *
 * On the host, the three lark-cli steps are idempotent and abort the install on failure
 * (see docs/INTEGRATE-LARK-CLI.md §4.2, §4.4).
 */

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';
import { DATA_DIR, ZYLOS_DIR } from '../src/lib/config.js';
import {
  isSandboxHook,
  installLarkCliBinary,
  installLarkCliSkills,
  syncCredentialsToLarkCli,
} from './post-install-shared.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_DIR = path.resolve(__dirname, '..');

// Minimal initial config - full defaults are in src/lib/config.js
const INITIAL_CONFIG = {
  enabled: true,
  webhook_port: 3457,
  message: { useMarkdownCard: true }
};

const isInteractive = process.stdin.isTTY === true;

/**
 * Prompt user for input (only works in terminal mode).
 */
function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

console.log('[post-install] Running lark-specific setup...\n');

// 1. Create subdirectories
console.log('Creating subdirectories...');
fs.mkdirSync(path.join(DATA_DIR, 'logs'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'media'), { recursive: true });
console.log('  - logs/');
console.log('  - media/');

// 2. Create default config if not exists
const configPath = path.join(DATA_DIR, 'config.json');
if (!fs.existsSync(configPath)) {
  console.log('\nCreating default config.json...');
  fs.writeFileSync(configPath, JSON.stringify(INITIAL_CONFIG, null, 2));
  console.log('  - config.json created');
} else {
  console.log('\nConfig already exists, skipping.');
}

if (isSandboxHook()) {
  console.log('[zylos-lark] Running in a sandbox: skipping lark-cli integration (see zylos-lark#140).');
} else {
  // 3. Ensure lark-cli binary is installed
  console.log('\nEnsuring lark-cli binary is installed...');
  installLarkCliBinary();

  // 4. Ensure lark-cli sub-skills are present under references/
  console.log('\nEnsuring lark-cli sub-skills are installed...');
  installLarkCliSkills(SKILL_DIR);

  // 5. Sync App ID / Secret from the Zylos .env into lark-cli's keychain via
  //    `lark-cli config init` (skipped when unchanged; users logged in via
  //    `lark-cli auth login` are preserved), so subsequent `--as bot` calls
  //    just work. ZYLOS_LARK_FORCE_CLI_INIT=1 forces a re-sync.
  console.log('\nSyncing App credentials to lark-cli keychain...');
  syncCredentialsToLarkCli();
}

// 6. Prompt for verification token (terminal mode, webhook transport only).
//    The default websocket transport (long connection) does not use it.
let transport = 'websocket';
try {
  transport = JSON.parse(fs.readFileSync(configPath, 'utf8')).transport || 'websocket';
} catch (e) {}

if (isInteractive && transport === 'webhook') {
  console.log('\nVerification Token (REQUIRED for webhook security):');
  const token = await ask('  Verification Token (from Event Subscriptions page): ');
  if (token) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.bot = config.bot || {};
    config.bot.verification_token = token;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    console.log('  ✓ Verification token saved to config.json');
  } else {
    console.log('  WARNING: Verification token is required for the service to start in webhook mode.');
    console.log('  You must set bot.verification_token in config.json before starting.');
  }

  const encryptKey = await ask('  Encrypt Key (optional, for payload encryption) [press Enter to skip]: ');
  if (encryptKey) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.bot = config.bot || {};
    config.bot.encrypt_key = encryptKey;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    console.log('  ✓ Encrypt key saved to config.json');
  }
}

// Note: PM2 service is started by Claude after this hook completes.

console.log('\n[post-install] Complete!');

// Read domain from zylos config for webhook URL display
let webhookUrl = 'https://<your-domain>/lark/webhook';
try {
  const zylosConfig = JSON.parse(fs.readFileSync(path.join(ZYLOS_DIR, '.zylos/config.json'), 'utf8'));
  if (zylosConfig.domain) {
    const protocol = zylosConfig.protocol || 'https';
    webhookUrl = `${protocol}://${zylosConfig.domain}/lark/webhook`;
  }
} catch (e) {}

console.log('\n========================================');
console.log('  Lark Setup — Remaining Steps');
console.log('========================================');
console.log('');
console.log('After the service starts, go to the developer console:');
console.log('  open.larksuite.com/app');
console.log('');
console.log('1. Enable "Bot" capability');
console.log('2. Subscribe to event: im.message.receive_v1');
if (transport === 'webhook') {
  console.log('3. Set subscription mode to "webhook"');
  console.log(`4. Set Request URL: ${webhookUrl}`);
} else {
  console.log('3. Set subscription mode to long connection (WebSocket); no Request URL or Verification Token needed');
}
console.log('');
console.log('First private message to the bot will auto-bind the sender as owner.');
console.log('========================================');
