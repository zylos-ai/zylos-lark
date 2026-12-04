# zylos-lark Design Document

**Version**: v1.0
**Date**: 2026-02-08
**Author**: Zylos Team
**Repository**: https://github.com/zylos-ai/zylos-lark
**Status**: Implemented

---

## 1. Overview

### 1.1 Component Overview

zylos-lark is a Zylos communication component that enables bidirectional messaging between users and the Claude Agent via the Lark (international) Webhook API.

| Property | Value |
|----------|-------|
| Type | Communication |
| Priority | P0 |
| Dependency | C4 Communication Bridge |
| Base Code | zylos-infra/lark-agent (~80% reused) |

### 1.2 Core Features

| Feature | Description | Priority |
|---------|-------------|----------|
| Direct message receiving | Receive direct messages from authorized users | P0 |
| Message sending | Send messages to specified users/groups via C4 | P0 |
| Auto owner binding | First direct message user automatically becomes admin | P0 |
| User whitelist | Restrict usage to authorized users only | P0 |
| Group @mention | Receive @bot messages in group chats | P1 |
| Smart Groups | Receive all messages from designated groups | P1 |
| Image receiving | Download and pass image paths to Claude | P1 |
| File receiving | Download and pass file paths to Claude | P2 |
| Group context | Include recent group messages with @mentions | P1 |

### 1.3 Out of Scope

- Voice message handling
- Video processing
- Lark approval/calendar creation (handled via CLI)
- Lark interactive card messages

---

## 2. Directory Structure

### 2.1 Skills Directory (Code)

```
~/zylos/.claude/skills/lark/
├── SKILL.md              # Component metadata (v2 format with lifecycle)
├── package.json          # Dependency definitions
├── ecosystem.config.cjs  # PM2 configuration
├── scripts/
│   └── send.js           # C4 standard send interface
├── hooks/
│   ├── post-install.js   # Post-install hook (create dirs, configure PM2)
│   ├── pre-upgrade.js    # Pre-upgrade hook (backup config)
│   └── post-upgrade.js   # Post-upgrade hook (config migration)
└── src/
    ├── index.js          # Main entry point (Webhook server)
    ├── cli.js            # Lark API CLI tool
    ├── admin.js          # Admin CLI
    └── lib/
        ├── config.js     # Configuration loader
        ├── client.js     # API auth client
        ├── message.js    # Message send/receive
        ├── document.js   # Document/spreadsheet operations
        ├── calendar.js   # Calendar queries
        ├── chat.js       # Group management
        └── contact.js    # Contact lookup
```

### 2.2 Data Directory (Runtime Data)

```
~/zylos/components/lark/
├── config.json           # Runtime configuration
├── group-cursors.json    # Group message cursors (tracks processed messages)
├── user-cache.json       # User name cache
├── media/                # Media file storage (images, files, etc.)
└── logs/                 # Log directory (managed by PM2)
    ├── out.log
    ├── error.log
    └── <chat_id>.log     # Per-conversation message logs
```

---

## 3. Architecture

### 3.1 Component Architecture Diagram

```
┌─────────────────────────────────────────────────────────┐
│                     zylos-lark                           │
├─────────────────────────────────────────────────────────┤
│                                                          │
│  ┌──────────────┐    ┌──────────────┐                   │
│  │  index.js    │───▶│  config.js   │                   │
│  │  (Express)   │    │  Whitelist+Owner                 │
│  └──────┬───────┘    └──────────────┘                   │
│         │                                                │
│         │ Webhook receive                                │
│         ▼                                                │
│  ┌──────────────┐                                       │
│  │  message.js  │  Download media locally                │
│  └──────┬───────┘                                       │
│         │                                                │
│         ▼                                                │
│  ┌──────────────────────────────────┐                   │
│  │ c4-receive (comm-bridge)         │ → C4 Bridge       │
│  └──────────────────────────────────┘                   │
│                                                          │
│  ┌──────────────┐                                       │
│  │  send.js     │  ← Called by C4 to send messages      │
│  └──────────────┘                                       │
│                                                          │
└─────────────────────────────────────────────────────────┘
```

### 3.2 Module Responsibilities

| Module | File | Responsibility |
|--------|------|----------------|
| Main | index.js | Express Webhook server, event handling, message formatting, calling c4-receive via lib/c4.js |
| Config | lib/config.js | Load .env + config.json, hot-reload configuration |
| Client | lib/client.js | Lark API authentication (app_id + app_secret -> tenant_access_token) |
| Message | lib/message.js | Send/receive messages, file upload/download |
| Document | lib/document.js | Document reading, spreadsheet read/write |
| Calendar | lib/calendar.js | Calendar event queries |
| Chat | lib/chat.js | Group listing, search, member queries |
| Contact | lib/contact.js | User information lookup |
| C4 | lib/c4.js | Call c4-receive, pass `--session-group` when Core supports it, handle rejections |
| Session group | lib/session-group.js | Derive the session group from an endpoint (fixed rules) |
| Endpoint | lib/endpoint.js | Build/parse the structured endpoint string |
| Redact | lib/redact.js | Mask secrets (app_secret, tokens, Authorization, encrypt_key, verification_token, API/private keys) in SDK logger output, console logs (arguments formatted, then redacted) and `admin.js show`; bounded, memoized copy of logged objects. Masks legacy `t-`/`u-`/`a-`/`ur-` tokens and JWS-shaped (`eyJ…`) OAuth v2 tokens. Non-secret output equals `util.format` for plain objects, arrays, Maps, Sets, class instances, symbol keys and errors (incl. `[cause]`, `[errors]`, subclasses); it differs for collections over 100 entries (`… N more` marker), values past the 5000-value budget (`[Truncated]`), Buffers (`[binary N bytes]`), URL objects (string), axios errors (summary), accessors (value, not `[Getter]`), Array/Map/Set subclass names, and harmless text that looks like a secret |
| Send | scripts/send.js | C4 standard interface for sending text and media |
| Session group query | scripts/session-group.js | Print the session group for an endpoint |
| Admin | src/admin.js | CLI for managing config (groups, whitelist, owner) |
| CLI | src/cli.js | Lark API command-line tool |

---

## 4. C4 Integration

### 4.1 Receive Flow (Lark -> Claude)

```
User sends message
     │
     ▼
┌─────────────┐
│  index.js   │  Listens for Lark Webhooks
└─────┬───────┘
      │ 1. Decrypt (if encrypt_key is set)
      │ 2. Owner / whitelist validation
      │ 3. Group permission check
      ▼
┌─────────────┐
│ Format msg  │
└─────┬───────┘
      │ Format: "[Lark DM] username said: message content"
      │         "[Lark GROUP] username said: [context] message content"
      ▼
┌─────────────┐
│ c4-receive  │  C4 Bridge interface
└─────┬───────┘
      │ --channel lark
      │ --endpoint <chat_id>|type:...
      │ --content "..."
      │ [--session-group dm-<chat_id> | group-<chat_id>[:topic-<thread_id>]]
      │   (only when c4-receive-options.json lists it; otherwise no group
      │    is derived and the argv is the same as before)
      │ 35s timeout -> "may not have reached me" notice, never resent
      ▼
┌─────────────┐
│   Claude    │  Processes message
└─────────────┘
```

### 4.2 Send Flow (Claude -> Lark)

```
Claude needs to reply
      │
      ▼
┌─────────────┐
│  c4-send    │  C4 Bridge
└─────┬───────┘
      │ c4-send lark <chat_id> "message content"
      ▼
┌──────────────────────────────────────┐
│ ~/zylos/.claude/skills/lark/scripts/send.js │
└─────┬────────────────────────────────┘
      │ 1. Parse arguments
      │ 2. Check for media prefix [MEDIA:type]
      │ 3. Call Lark API
      ▼
┌─────────────┐
│ Lark        │  User receives message
└─────────────┘
```

### 4.3 send.js Interface Specification

```bash
# Location: ~/zylos/.claude/skills/lark/scripts/send.js
# Usage: node send.js <chat_id> <message>
# Returns: 0 on success, non-zero on failure

# Plain text
node send.js "oc_xxx" "Hello!"

# Send image
node send.js "oc_xxx" "[MEDIA:image]/path/to/photo.jpg"

# Send file
node send.js "oc_xxx" "[MEDIA:file]/path/to/document.pdf"
```

**Output.** On success the last stdout line is a JSON object with the ids of
the Lark messages that were created:

```
Message sent successfully
{"ok":true,"message_id":"om_xxx","message_ids":["om_xxx"]}
```

- `message_ids` lists every message Lark created, in send order. A long text is
  split into several messages (the `Sent N chunks` line is printed before them),
  and a markdown card that fails falls back to one or more plain-text messages.
- `message_id` is the first of them (for a reply, the message that quotes the
  trigger message).
- The human-readable lines before it (including fallback logs) are unchanged;
  callers that only check the exit code or look for `Message sent successfully`
  keep working. To read the id, parse the last non-empty stdout line.
- No JSON line is printed on failure (exit 1) or for `[SKIP]`.

### 4.4 Message Format Specification

**Incoming message format:**

```
# Direct message
[Lark DM] Howard said: Hello

# Group @mention (with context)
[Lark GROUP] Howard said: [Group context - recent messages before this @mention:]
[Alice]: Do we need to deploy today?
[Bob]: Let me confirm first

[Current message:] @Zylos Can you take a look

# With image
[Lark DM] Howard said: [image] What is this ---- file: ~/zylos/components/lark/media/lark-xxx.png
```

---

## 5. Configuration

### 5.1 config.json Structure

```json
{
  "enabled": true,
  "webhook_port": 3457,

  "bot": {
    "encrypt_key": ""
  },

  "owner": {
    "bound": false,
    "user_id": "",
    "open_id": "",
    "name": ""
  },

  "whitelist": {
    "enabled": false,
    "private_users": [],
    "group_users": []
  },

  "allowed_groups": [],
  "smart_groups": [],

  "proxy": {
    "enabled": false,
    "host": "",
    "port": 0
  },

  "message": {
    "context_messages": 10
  }
}
```

### 5.2 Configuration Reference

| Field | Type | Description |
|-------|------|-------------|
| enabled | boolean | Component enable/disable toggle |
| webhook_port | number | Webhook listening port |
| bot.encrypt_key | string | Lark event encryption key (optional) |
| owner.bound | boolean | Whether an owner has been bound |
| owner.user_id | string | Owner's user_id |
| owner.open_id | string | Owner's open_id |
| owner.name | string | Owner's display name |
| whitelist.enabled | boolean | Whitelist enable/disable toggle |
| whitelist.private_users | string[] | Whitelisted users for direct messages |
| whitelist.group_users | string[] | Whitelisted users for group chats |
| allowed_groups | object[] | Groups where @mention is allowed |
| smart_groups | object[] | Groups where all messages are monitored |
| proxy.enabled | boolean | Proxy enable/disable toggle |
| message.context_messages | number | Number of group context messages to include |
| message.history_max_chats | number | Optional. Max group chats/threads kept in the in-memory reply-context history; least-recently-used are evicted beyond this. Default: 500 |
| message.history_idle_ttl_hours | number | Optional. Drop a chat/thread's in-memory history after this many hours without a new message or context read (re-fetched from the API on next use). Default: 24 |
| transport | string | `websocket` (long connection, default) or `webhook` |
| ws_pong_timeout_sec | number | Optional. WebSocket half-open watchdog: controlled process restart when no pong arrives for this many seconds (only after at least one pong was seen in the process). Default: 3 x server ping interval (360s today). `0` disables watchdog restarts (monitoring and logs stay on). Values < 30 are rejected with a WARN (default used). Read at startup. |

### 5.2.1 WebSocket Transport and Half-Open Watchdog

In `websocket` mode (`src/lib/transport/websocket.js`) events arrive over the
SDK's `WSClient` long connection. The SDK pings every server-provided interval
(currently 120s) but has no pong timeout, so a half-open socket (stays OPEN, no
close/error, no inbound frames) would never trigger its `autoReconnect`.

**Recovery is a controlled process restart, not an in-process client swap.**
SDK 1.59.0 cannot be reliably destroyed: `close()` does not cancel a
`reConnect()` closure already awaiting `pullConnectConfig()` (it still opens a
socket and schedules further reconnects afterwards), and each `WSClient`
creates a `DataCache` whose 10s `setInterval` is never cleared. Replacing
clients in one process would accumulate those. Process exit is the only
complete cleanup, so exactly one `WSClient` is created per process.

The transport:

- Detects pongs by wrapping the WSClient instance's `handleControlData` and
  matching control frames with header `type=pong` (coupled to
  `@larksuiteoapi/node-sdk` internals, verified on 1.59.0 — re-check on SDK
  upgrades). The wrapper always delegates to the SDK handler. Tracks
  `lastPongAt` and a pong count.
- Runs an unref'd watchdog (10s tick). If a pong has been seen in this process
  and none arrives for `ws_pong_timeout_sec` (default 3 x ping interval) it
  logs `ws half-open detected ... -> requesting controlled process restart`
  (ERROR), closes the WSClient best-effort, runs the host's graceful shutdown
  (stop timers, persist user cache, close the HTTP server, flush stdout/stderr)
  and exits with code **75**; PM2 `autorestart` starts a fresh process. A hard
  deadline of **4s** (below PM2 `kill_timeout` 5s) forces the exit if cleanup
  hangs.
- Never restarts if no pong has ever been observed in the process (pong
  detection may be broken after an SDK upgrade): logs a one-time WARN after 2
  intervals instead. This rules out a boot loop.
- Cross-process rate limit (`src/lib/transport/restart-guard.js`): at most
  **3 restarts per 30 minutes**, recorded in
  `~/zylos/components/lark/ws-restart-state.json`
  (`{"version":1,"restarts":[{"at":<ms>,"reason":"pong-timeout","pid":<n>}]}`),
  written atomically (same-dir temp file, fsync, rename). Lock and ledger
  bodies are written completely (short writes are looped; zero progress or
  an error fails closed: a short lock write keeps the partial lock and
  refuses, a short ledger write removes only our own temp file, leaves the
  ledger unchanged and refuses the restart). When the limit is
  reached the restart is suppressed with one ERROR per episode and the
  watchdog keeps monitoring until the oldest entry leaves the window.
  Fail-safe: a corrupt or unreadable state file counts as "limit reached" (the
  file is reset to a full window so restarts resume after 30 min), and if the
  restart record cannot be persisted (e.g. unwritable dir) the restart is
  refused.
- The rate limit is **serialized by an exclusive lock file**
  (`ws-restart-state.json.lock`, created with `O_CREAT|O_EXCL`, holding
  `{pid, acquiredAt, token}`). The whole read -> decide -> persist transaction
  runs inside the lock, so concurrent processes cannot all take the last slot.
  Acquisition is async (jittered 5-25ms `setTimeout` retries, 2s timeout; the
  event loop is never blocked). Release is in `finally` and only removes the
  lock if it still carries our token. If the lock cannot be taken, this
  attempt is refused as `lock-unavailable` (distinct from corruption);
  monitoring continues and the watchdog retries every 60s.
- **No automatic stale-lock takeover.** zylos-lark runs as a single PM2
  instance, so genuine contention is essentially nil, while every auto-break
  scheme we tried (rename-then-verify, link restore) opened worse failure
  modes (a live holder losing its lock while a third process also enters the
  critical section). The lock is therefore only *observed for reporting*
  (`lstat` + read, never unlink/rename/link of a lock we do not own):
  `free`; `held-by-self` (the lock names this process's pid AND a token this
  process minted — e.g. left behind when fsync/close failed after the content
  was written; never auto-deleted either, because of path-replacement
  races); `held-by-live-pid` (`kill(pid, 0)` succeeds or EPERM);
  `held-by-dead-pid` (explicit ESRCH); `unknown-owner` (a lock entry exists
  but has no valid pid, is empty/unparseable, or cannot be read);
  `path-error` (no lock entry can exist or be inspected: data dir missing,
  a path component is not a directory, or the dir is not accessible).
- **Lock init failure:** if writing our content fails right after the
  `O_EXCL` create, the lock is *not* unlinked by path (the pathname may
  already belong to another process; an fd-vs-path identity check is not
  robust against every race). The attempt fails closed and the leftover is
  reported like any other blocking lock: `held-by-self` if our content was
  written, otherwise `unknown-owner` / `error=empty`.
- **Permanently blocked states** (restarts stay refused until an operator
  acts): an empty lock left by a crash between create and write, or by a lock
  init failure (`unknown-owner`, `error=empty`); a lock this process left
  after a failed fsync/close (`held-by-self`); a lock whose owner died
  (`held-by-dead-pid`); a lock whose dead owner's pid was reused by an
  unrelated live process (`held-by-live-pid`); an unreadable lock
  (`unknown-owner`, `error=EACCES`); a broken data dir (`path-error`).
- **Detection:** at startup (a restarted process re-detects a leftover lock
  immediately) and on every watchdog tick (one `lstat`, 10s), plus on a
  refused restart. ERROR lines — `ws restart lock present at startup ->
  watchdog restarts BLOCKED`, `ws restart lock held -> watchdog restarts
  BLOCKED`, `ws half-open detected ... -> process restart DEFERRED
  (lock-unavailable: ...)`, `ws watchdog restarts STILL BLOCKED for <n>m`,
  `ws restart lock holder changed` — carry
  `lock <path> state=<state> pid=<pid> age=<s>s [error=<code>]` and the
  recovery hint. Cadence within one episode: immediately, then after 5, 30 and
  60 minutes, then hourly; a changed holder/state/error logs at once and
  restarts the cadence. When the lock disappears (or is acquired) exactly one
  `ws restart lock released after <n>m ...; watchdog restarts re-enabled`
  line is logged.
- **`/health`** derives every lock field from ONE fresh observation per
  request: `lockPath`, `lockState`, `lockAgeSec`, `lockOwnerPid`, `lockError`
  (`ENOENT-during-read`, `ENOENT-parent`, `ENOTDIR`, `EACCES`, `EPERM`,
  `empty`, `unparseable`, ...), `restartSuppressed` /
  `restartSuppressedReason` (`lock-unavailable` whenever the lock is not
  free), `recoveryHint`, and `restartBlockedSince` (start of the tracked
  episode; null when free, or until the next tick registers a just-appeared
  lock). The tick-tracked episodes are exposed separately, as watcher state:
  `currentBlockedEpisode` `{since, lastLoggedAt, logCount, endedAt: null}` —
  the episode the watchdog is tracking, which may lag the fresh observation
  by up to one tick (10s) when a lock appears or disappears — and
  `lastBlockedEpisode` — the last FINISHED episode (`endedAt` always set), or
  null. Lock tokens are never logged or exposed.
- **Manual recovery** — the hint is specific to the observed state (same
  wording in logs and `/health`):
  - holder may be a live zylos-lark (`held-by-self`: *this zylos-lark process
    holds it*; `held-by-live-pid`: *the holder may be a running zylos-lark*):
    *run `pm2 stop zylos-lark`, confirm `ps -p <pid>` no longer shows that pid
    and `pm2 ls` shows no running zylos-lark, then remove `<lock path>`, then
    `pm2 start zylos-lark`.* The service restart is required here: the lock
    must never be removed while its possible holder is running.
  - holder dead or unidentifiable (`held-by-dead-pid`, `unknown-owner` with
    readable content): *verify the holder first: `ps -p <pid>` shows that pid
    is not a running zylos-lark process (or: the lock names no valid owner
    pid) and `pm2 ls` shows no second zylos-lark instance; only then remove
    `<lock path>` manually to re-enable watchdog restarts.* No service
    restart is needed; the next watchdog tick logs the release.
  - lock observed but unreadable (`EACCES`/`EPERM` on read): *restore read
    access to `<lock path>` for the zylos-lark user, then re-check.*
  - `path-error` `ENOTDIR`: *the data directory path is invalid (`<dir>` or
    one of its parents is not a directory); fix or recreate the component data
    dir `<dir>`, no lock file exists to remove.*
  - `path-error` `ENOENT-parent`: *the data directory `<dir>` does not exist;
    recreate the component data dir (owned by the zylos-lark user), no lock
    file exists to remove.*
  - `path-error` `EACCES`/`EPERM`: *restore access to `<dir>` for the
    zylos-lark user (read + search, and write for restarts), then re-check.*
- PM2: watchdog exits happen only after >= one full pong timeout of uptime, so
  they never count as unstable restarts (`min_uptime` default 1s) toward
  `max_restarts: 10`.
- Logs: `ws pong late` (WARN, once per episode), `ws half-open detected`
  (ERROR), `ws restart: exiting with code 75 ...`, `ws previous watchdog
  restart at ...` on startup after a restart, and a 30-minute `ws heartbeat ok`
  summary. The WS URL (contains credentials) is never logged.
- `/health` includes `lastPongAt`, `lastPongAgeSec`, `pongCount`,
  `restartPending`, `restartSuppressed`, `restartSuppressedReason`,
  `restartsInWindow`, `lastRestartAt`, `lastRestartReason`.
  `restartSuppressedReason` is one of `rate-limited`, `corrupt`,
  `write-failed`, `lock-unavailable`, `guard-error`; plus the lock fields
  listed above.
- Tests: `test/ws-pong-watchdog.test.js` (fake clock + fake client: decision
  logic, rate limit, state file), `test/ws-real-sdk.test.js` (real SDK
  in-process against a loopback fake Lark server, including the SDK
  limitation above), `test/ws-restart-process.test.js` (real child
  processes exit 75 and are restarted by a PM2 stand-in) and
  `test/restart-guard-lock.test.js` (8 real processes racing for the last
  slot, 5 rounds, exactly one wins; no-lock / write-only-lock mutants must
  over-admit; dead/live/unknown-owner locks are never taken over and the
  ledger is not touched; release paths).

### 5.3 Environment Variables (~/zylos/.env)

```bash
# Lark App credentials (required)
LARK_APP_ID=cli_xxx
LARK_APP_SECRET=xxx
```

---

## 6. Security

### 6.1 Auto Owner Binding

**Design principle**: The first user to send a direct message automatically becomes the owner (admin).

```
User sends direct message
      │
      ▼
┌─────────────────┐
│ Check owner     │
│ bound == false? │
└────────┬────────┘
         │
    ┌────┴────┐
    │         │
  Unbound    Bound
    │         │
    ▼         ▼
Bind as owner  Proceed with normal validation
Save config
```

**Recorded on binding**: user_id, open_id, name

### 6.2 User Validation Flow

```
User sends message
      │
      ▼
┌─────────────────┐
│ Is owner?       │ → Yes → Allow
└────────┬────────┘
         │ No
         ▼
┌─────────────────┐
│ Whitelist off?  │ → Yes → Allow
└────────┬────────┘
         │ No (whitelist enabled)
         ▼
┌─────────────────┐
│ On whitelist?   │ → Yes → Allow
└────────┬────────┘
         │ No
         ▼
       Ignore message
```

### 6.3 Group Permissions

| Group Type | @mention response | Receive all messages | Permission required |
|------------|:-----------------:|:--------------------:|---------------------|
| smart_groups | Y | Y | None |
| allowed_groups | Y | N | Whitelist or Owner |
| Other groups | Owner only | N | Owner only |

---

## 7. Differences from Telegram Component

| Aspect | zylos-telegram | zylos-lark |
|--------|---------------|------------|
| Protocol | Telegram Bot API (long polling) | Lark Webhook (HTTP POST) |
| Entry point | bot.js (Telegraf) | index.js (Express) |
| Authentication | Bot Token | App ID + Secret -> tenant_access_token |
| Message encryption | None | AES-256-CBC (optional) |
| Owner identifier | chat_id + username | user_id + open_id |
| Whitelist structure | chat_ids[] + usernames[] | private_users[] + group_users[] |
| CLI tool | None | cli.js (documents/spreadsheets/calendar/groups) |
| Additional features | None | Spreadsheet read/write, document access, calendar queries |

---

## 8. Service Management

### 8.1 PM2 Configuration

```javascript
// ecosystem.config.cjs
const path = require('path');
const os = require('os');

module.exports = {
  apps: [{
    name: 'zylos-lark',
    script: 'src/index.js',
    cwd: path.join(os.homedir(), 'zylos/.claude/skills/lark'),
    env: { NODE_ENV: 'production' }
  }]
};
```

### 8.2 Service Commands

```bash
pm2 start ~/zylos/.claude/skills/lark/ecosystem.config.cjs
pm2 stop zylos-lark
pm2 restart zylos-lark
pm2 logs zylos-lark
```

---

## 9. Lifecycle Management (v2 Hooks)

### 9.1 Install/Uninstall Flow

```bash
# Install
zylos install lark
# 1. git clone to ~/zylos/.claude/skills/lark
# 2. npm install
# 3. Create data_dir
# 4. Register PM2 service
# 5. Execute post-install hook

# Upgrade
zylos upgrade lark
# 1. pre-upgrade hook (backup config)
# 2. git pull
# 3. npm install
# 4. post-upgrade hook (config migration)
# 5. PM2 restart service

# Uninstall
zylos uninstall lark [--purge]
# 1. Remove PM2 service
# 2. Delete skill directory
# 3. --purge: delete data directory
```

---

## 10. Acceptance Criteria

- [ ] `zylos install lark` completes installation on a fresh environment
- [ ] `node send.js <chat_id> <message>` sends messages correctly
- [ ] Direct messages are correctly forwarded to c4-receive
- [ ] Group @mentions include context and are forwarded to c4-receive
- [ ] Images are downloaded and their paths are passed through
- [ ] Auto owner binding flow works correctly
- [ ] Owner can @bot in any group to trigger a response
- [ ] admin.js correctly manages configuration
- [ ] `zylos upgrade lark` preserves user config and performs migration
- [ ] `zylos uninstall lark` cleans up correctly

---

## Appendix

### A. Dependencies

```json
{
  "dependencies": {
    "@larksuiteoapi/node-sdk": "^1.0.0",
    "axios": "^1.6.0",
    "dotenv": "^16.4.5",
    "express": "^4.18.2",
    "form-data": "^4.0.0"
  }
}
```

### B. References

- [Lark Open Platform Documentation](https://open.larksuite.com/document/)
- [Lark Node SDK](https://github.com/larksuite/node-sdk)
- [zylos-telegram DESIGN.md](../zylos-telegram/DESIGN.md)

---

*End of document*
