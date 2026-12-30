---
name: lark
version: 0.4.8
description: >-
  Lark (international) channel; for Feishu (飞书, China) use the feishu
  component. Use to reply to or send messages and media to Lark users or groups,
  manage DM or group access, configure the bot, troubleshoot webhook or service
  issues, or operate Lark via the bundled lark-cli: docs, sheets, slides, Base,
  calendar, tasks, mail, drive, wiki, OKR, approval, attendance, video meetings,
  minutes, Miaoda/Spark apps, OpenAPI.
type: communication
engines: {
  # zylos: ">=X.Y.Z"  # Set the verified Core minimum before release.
}

c4:
  delivery: stdin
c4_capabilities:
  attachments: true

lifecycle:
  npm: true
  service:
    type: pm2
    name: zylos-lark
    entry: src/index.js
  data_dir: ~/zylos/components/lark
  hooks:
    post-install: hooks/post-install.js
    pre-upgrade: hooks/pre-upgrade.js
    post-upgrade: hooks/post-upgrade.js
  preserve:
    - config.json
    - .env
    - data/

upgrade:
  repo: zylos-ai/zylos-lark
  branch: main

config:
  required:
    - name: LARK_APP_ID
      description: "App ID (open.larksuite.com/app -> Credentials)"
    - name: LARK_APP_SECRET
      description: "App Secret (same page as App ID)"
      sensitive: true

next-steps: "The install flow has already started the service when these steps run. Lark checks the event settings when they are saved in the developer console (long-connection mode needs a live connection from the running service; a webhook Request URL needs the running service to answer Lark's challenge), so save them only once the service is up. 1) Read transport from ~/zylos/components/lark/config.json (default websocket; a fresh install has no transport key, so it is websocket). 2) WEBSOCKET (default): no Verification Token is needed; go to step 4. 3) WEBHOOK: if config.bot.verification_token is empty, the service exits at startup by design, so the start check above will have failed. a) Ask the user for the Verification Token (developer console Event Subscriptions page) and write it to config.bot.verification_token. b) Encrypt Key is optional; if provided, write it to config.bot.encrypt_key. c) Run pm2 restart zylos-lark and confirm it stays online. 4) With the service online, tell the user to open open.larksuite.com/app, enable the Bot capability, subscribe to im.message.receive_v1, and save how events arrive: WEBSOCKET: set the subscription mode to long connection. WEBHOOK: read domain from ~/zylos/.zylos/config.json and set Request URL https://{domain}/lark/webhook."

bin:
  lark-cli: node_modules/@larksuite/cli/scripts/run.js

sandbox:
  persistent_home: true  # lark-cli keeps its user login in HOME
  env:
    - LARK_APP_ID
    - LARK_APP_SECRET
  domains:
    - open.larksuite.com
    - "*.larksuite.com"
    - github.com
    - objects.githubusercontent.com
    - release-assets.githubusercontent.com
    - registry.npmmirror.com
    - cdn.npmmirror.com
  public_web:
    routes: [/lark/webhook]

http_routes:
  - path: /lark/webhook
    type: reverse_proxy
    target: localhost:3457
    strip_prefix: /lark

dependencies:
  - comm-bridge
  - voice-asr
---

# Lark

Lark (international) communication channel for zylos.

Depends on: comm-bridge (C4 message routing).

## Running lark-cli

- If `zylos component --help` lists `exec`, use `zylos component exec lark -- lark-cli …` in both Host and Sandbox mode. For each `lark-cli` example below, prepend `zylos component exec lark --` and keep the original arguments.
- On older Core without `component exec` (Host only), run `lark-cli …` directly.

Use the same rule for command examples returned by `skills list` and `skills read`.

## Bundled Capability Modules (lark-cli)

The component includes lark-cli with its capability modules. Use `lark-cli skills list` to discover modules and `lark-cli skills read <module>` to read their instructions before invoking commands.

- Install and upgrade hooks verify the component-owned CLI. On the host, they sync App credentials from `ZYLOS_DIR/.env` (default `~/zylos/.env`) into the lark-cli keychain.

A fresh sandbox install skips lark-cli credential sync until the owner approves the App ID and Secret in `sandbox.env`. After approval, the service and lifecycle hooks can read the projected values. A later upgrade or a credential sync rerun in the sandbox can use them.

Sandbox hooks configure lark-cli in the component's sandbox HOME. Login state survives between sandbox runs only if that HOME is persistent. [Credential migration follow-up](https://github.com/zylos-ai/zylos-feishu/issues/63)

After switching between Host and Sandbox, the service adds this component's lark-cli app profile at startup if it is missing. If lark-cli still reports that it is unconfigured, restart the service with `pm2 restart zylos-lark`. Sign in again in the new mode with `lark-cli auth login` if you need user access there.

**Identity (`--as bot` vs `--as user`)**:

> ⚠️ **Prefer user identity for content operations.** When querying or editing documents, wiki / knowledge bases, drive files, sheets, or Base via lark-cli, default to `--as user` (OAuth-authorized; 7-day rolling refresh token). The bot identity is not a member of any knowledge space and lacks drive scopes, so bot-identity content queries silently find nothing. Bot identity is appropriate for IM messaging operations.

- `--as bot` works out of the box for app/tenant-level operations (IM messaging, contacts, events). No extra login needed.
- `--as user` is the default for content operations (docs, wiki, drive, sheets, Base — see note above) and is required for surfaces tied to a real user's data (calendar, mail-write, tasks, attendance, OKR, minutes, VC-agent). If lark-cli reports `<domain>_user_login_required`, start device authorization.

**Device authorization**

1. Run `lark-cli auth login --domain <name> --no-wait --json` to authorize a domain. For specific missing permissions, use `lark-cli auth login --scope "<scope1> <scope2>" --no-wait --json`.
2. Generate a QR code with `lark-cli auth qrcode "<verification_url>" --output <qr.png>`. Send the authorization URL and QR code to the user.
3. After the user confirms authorization, run `lark-cli auth login --device-code <device_code>` using the code returned in step 1.

### Module Index

Use the module names below with `lark-cli skills read <module>`.

#### Messaging & people
| Module | Use when… |
|---|---|
| `lark-im` | Send/search messages, manage groups and members, upload/download media (chunked for large files) |
| `lark-contact` | Resolve names/emails ↔ open_ids; look up department / contact info |

#### Docs & drive
| Module | Use when… |
|---|---|
| `lark-doc` | Lark Docs v2: create / fetch / update (DocxXML or Markdown); search Drive |
| `lark-sheets` | Spreadsheets: create, read/write cells, append rows, find |
| `lark-slides` | Presentations: create, read, page/element ops (XML protocol) |
| `lark-markdown` | Markdown file create / read / upload / edit |
| `lark-drive` | Drive files & folders: upload, download, copy, move, metadata |
| `lark-wiki` | Wiki: spaces, members, node hierarchy |
| `lark-whiteboard` | Whiteboards: query, export preview image, DSL edits |

#### Productivity
| Module | Use when… |
|---|---|
| `lark-base` | Base (multi-dim tables): search base, tables, fields, records, views, dashboards, forms, roles |
| `lark-calendar` | Calendar events: agenda, create, update, delete, attendees, reminders |
| `lark-task` | Task lists, subtasks, collaborators, status |
| `lark-mail` | Mail: draft / send / reply / forward / search; drafts, folders, labels, contacts, attachments, rules |

#### HR / workflow
| Module | Use when… |
|---|---|
| `lark-approval` | Approval instances and tasks |
| `lark-attendance` | Personal attendance / clock-in records |
| `lark-okr` | OKR cycles, objectives, key results, alignment, metrics |

#### Meetings & A/V
| Module | Use when… |
|---|---|
| `lark-vc` | Video conferencing history, meeting summaries (notes/todos/chapters/transcripts), participant snapshots |
| `lark-vc-agent` | Have the bot join/leave a live meeting on the user's behalf; consume real-time events |
| `lark-minutes` | Minutes: list, basic info, transcripts, AI summaries |
| `lark-note` | Meeting notes (纪要): query note detail by note_id, get note_doc_token / verbatim_doc_token, read unified transcripts |

#### Apps & low-code
| Module | Use when… |
|---|---|
| `lark-apps` | Miaoda/Spark apps: create, publish HTML sites, local full-stack dev, cloud-based generation, DB ops, release management |

#### Workflows & platform
| Module | Use when… |
|---|---|
| `lark-workflow-meeting-summary` | Roll up meeting minutes over a time range |
| `lark-workflow-standup-report` | Orchestrate calendar + task into a standup summary |
| `lark-event` | Subscribe / consume real-time events as NDJSON streams |
| `lark-openapi-explorer` | Discover native OpenAPI endpoints not yet wrapped by CLI shortcuts |
| `lark-skill-maker` | Author new sub-skills wrapping lark-cli (atomic APIs or multi-step flows) |
| `lark-shared` | Shared utilities / types referenced by other modules (rarely invoked directly) |

### Loading Convention

Before running `lark-cli <module> <subcmd>`:

1. Run `lark-cli skills list` and `lark-cli skills read <module>` to confirm exact subcommands, flags, and required vs. optional args.
2. If the module instructions reference additional documents under `references/`, read each relevant document with `lark-cli skills read <module> references/<file>`.
3. Run the command with `lark-cli <module> <subcmd> ...`.

Skipping step 1 risks calling wrong subcommand names or missing required flags — `lark-cli` is feature-rich and each module covers dozens of subcommands.

## Sending Messages

Send attachments per the comm-bridge rules. Lark includes images in the first
body message and sends each ordinary file as a native file message afterward.

For a proactive send (not a reply), use `<chat_id>|type:p2p` for a private chat
and `<chat_id>|type:group` for a group. The type tells a multi-session Core which
conversation the message belongs to. The message is still sent as a plain
message to the chat (no reply/quote), as with a bare `<chat_id>`, which also
still works (see [Session Groups](#session-groups-multi-session-core)). With
`|type:group`, a plain-text `@name` is turned into a real mention, as in group
replies.
To reply, use the `reply via` path exactly as given.

```bash
# Via C4 bridge (standard path — always use stdin form)
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "lark" "<chat_id>|type:p2p"
Hello!
EOF

# Send image to a group
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "lark" "<chat_id>|type:group"
[MEDIA:image]/path/to/image.png
EOF

# Send file
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "lark" "<chat_id>|type:p2p"
[MEDIA:file]/path/to/file.pdf
EOF
```

> ⚠️ `[MEDIA:...]` must be the only content in the message. Send text and media as separate calls.

Direct send (bypasses C4 logging, for testing only):
```bash
node ~/zylos/.claude/skills/lark/scripts/send.js <chat_id> "Hello!"
```

### CLI Commands

```bash
# Test authentication
npm run cli test

# Send messages
npm run cli send-group oc_xxx "Hello"

# Documents
npm run cli doc <doc_id>
npm run cli sheet-read <token> <range>

# Calendar
npm run cli calendar --days 7

# Groups
npm run cli chats
```

## Admin CLI

Manage bot configuration via `admin.js`:

```bash
ADM="node ~/zylos/.claude/skills/lark/src/admin.js"

# General
$ADM show                                    # Show full config
$ADM show-owner                              # Show current owner
$ADM help                                    # Show all commands

# DM Access Control
$ADM set-dm-policy <open|allowlist|owner>     # Set DM policy
$ADM list-dm-allow                            # Show DM policy + allowFrom list
$ADM add-dm-allow <user_id_or_open_id>        # Add user to dmAllowFrom
$ADM remove-dm-allow <user_id_or_open_id>     # Remove user from dmAllowFrom

# Group Management
$ADM list-groups                              # List all configured groups
$ADM add-group <chat_id> <name> [mode]        # Add group (mode: mention|smart)
$ADM remove-group <chat_id>                   # Remove a group
$ADM set-group-policy <disabled|allowlist|open>  # Set group policy
$ADM set-group-allowfrom <chat_id> <id1> [id2 ...]  # Set per-group allowed senders
$ADM set-group-history-limit <chat_id> <n>    # Set per-group context message limit
$ADM migrate-groups                           # Migrate legacy group config to new format

# Legacy aliases (backward-compatible, map to commands above)
# list-allowed-groups, add-allowed-group, remove-allowed-group → list-groups, add-group, remove-group
# list-smart-groups, add-smart-group, remove-smart-group → list-groups, add-group, remove-group
# enable-group-whitelist, disable-group-whitelist → set-group-policy allowlist|open
# list-whitelist, add-whitelist, remove-whitelist → list-dm-allow, add-dm-allow, remove-dm-allow
# enable-whitelist, disable-whitelist → set-dm-policy allowlist|open
```

After changes, restart: `pm2 restart zylos-lark`

## Receiving Messages

Older clients may send incoming files and their accompanying text as two separate messages.

## Downloading Media by Resource Key

In smart group mode, images and files sent without @mention are logged with
metadata only (image_key/file_key). Use `download.js` to fetch them on demand:

```bash
# Download image
node ~/zylos/.claude/skills/lark/scripts/download.js image <message_id> <image_key>

# Download file
node ~/zylos/.claude/skills/lark/scripts/download.js file <message_id> <file_key> [filename]

# Examples:
node ~/zylos/.claude/skills/lark/scripts/download.js image om_xxx img_v3_xxx
node ~/zylos/.claude/skills/lark/scripts/download.js file om_xxx file_v3_xxx report.pdf
```

The keys come from context messages like `[image, image_key: xxx, msg_id: xxx]`
or `[file: name.pdf, file_key: xxx, msg_id: xxx]`.

Output: local file path on success, error message on failure.

## Config Location

- Config: `~/zylos/components/lark/config.json`
- Logs: `~/zylos/components/lark/logs/`
- Media: `~/zylos/components/lark/media/`

## Lark Setup

### 1. Credentials

On the host, set these variables in `ZYLOS_DIR/.env` (default `~/zylos/.env`). For sandbox operation, the owner must approve both names in `sandbox.env` so Core can project them into the service environment.

```bash
LARK_APP_ID=your_app_id
LARK_APP_SECRET=your_app_secret
```

Get App ID and App Secret from your app's Credentials page: [open.larksuite.com/app](https://open.larksuite.com/app)

### 2. Console Configuration

Start the service first (credentials above; in webhook mode also the Verification Token from Event Security below). Lark checks the event settings when you save them: long-connection mode needs a live connection from the running service, and a webhook Request URL must answer Lark's challenge.

In the Lark developer console ([open.larksuite.com/app](https://open.larksuite.com/app)):

1. **Enable Bot capability**: Add capabilities → Bot (添加应用能力 → 机器人)
2. **Subscribe to events**: Event subscriptions → Add `im.message.receive_v1`
3. **Choose how events arrive**, matching `transport` in `config.json`:
   - `websocket` (default): set the subscription mode to long connection. No public URL, Request URL or Verification Token is needed.
   - `webhook`: set Request URL → `https://<your-domain>/lark/webhook` (the path is defined by `http_routes` in SKILL.md) and configure Event Security below.

### 3. Event Security

Webhook transport only; the default websocket transport does not use these settings.

Lark provides two security mechanisms for webhook events.

**Verification Token** (REQUIRED in webhook mode) — validates that requests come from Lark. In webhook mode the service will refuse to start without it.

In the console: Event subscriptions → Verification Token. Add to config:

```json
{
  "bot": {
    "verification_token": "your_verification_token_from_lark"
  }
}
```

**Encrypt Key** — encrypts event payloads using AES-256-CBC:

In the console: Event subscriptions → Encrypt Key. Add to config:

```json
{
  "bot": {
    "encrypt_key": "your_encrypt_key_from_lark"
  }
}
```

Both can be set together:

```json
{
  "bot": {
    "verification_token": "your_token",
    "encrypt_key": "your_key"
  }
}
```

### Cloudflare Users

If your domain is behind Cloudflare proxy with Flexible SSL mode, Caddy's automatic HTTPS will cause a redirect loop. Options:

1. **Change Cloudflare SSL to Full**: In Cloudflare dashboard → SSL/TLS → set mode to "Full" (recommended)
2. **Use HTTP mode**: Run `zylos config set protocol http` (automatically updates Caddyfile and reloads Caddy)

## Owner

First user to send a private message becomes the owner (primary partner).
Owner bypasses DM policy and per-group/per-channel allowlist checks. However, `groupPolicy: disabled` blocks all group messages, including from the owner.

Owner info stored in config.json:
```json
{
  "owner": {
    "bound": true,
    "user_id": "xxx",
    "open_id": "ou_xxx",
    "name": "Howard"
  }
}
```

## Access Control

### Permission Flow

DM and group access are controlled by **independent** top-level policies:

```json
{
  "dmPolicy": "owner",        // "open" | "allowlist" | "owner"
  "dmAllowFrom": ["ou_xxx"],  // used when dmPolicy = "allowlist"
  "groupPolicy": "allowlist", // "open" | "allowlist" | "disabled"
  "groups": { ... }           // per-group config (used when groupPolicy = "allowlist")
}
```

**Private DM (dmPolicy):**
1. Owner? → always allowed
2. `dmPolicy` = `open`? → anyone can DM
3. `dmPolicy` = `owner`? → only owner can DM
4. `dmPolicy` = `allowlist`? → check `dmAllowFrom` list; not in list → dropped

**Group message (groupPolicy):**
1. `groupPolicy` = `disabled`? → all group messages dropped
2. `groupPolicy` = `open`? → respond to @mentions from any group
3. `groupPolicy` = `allowlist`? → only configured groups; unlisted groups → only owner passes, others dropped silently
4. Per-group `allowFrom` set? → only listed senders pass (owner always bypasses)
5. Smart group (mode: `smart`)? → receive all messages, no @mention needed
6. Not smart? → only @mentions are processed, other messages are logged only

**Key points:**
- Owner bypasses allowlist checks only; `groupPolicy: disabled` blocks all group messages, including from owner
- `dmPolicy` and `groupPolicy` are fully independent — changing one never affects the other
- Group access is controlled by `groupPolicy` + `groups` config + per-group `allowFrom`
- No user-level whitelist for groups; use per-group `allowFrom` if you need to restrict specific senders

### Groups Config Format

Groups are stored in a map keyed by `chat_id`:

```json
{
  "groupPolicy": "allowlist",
  "groups": {
    "oc_xxx": {
      "name": "研发群",
      "mode": "mention",
      "requireMention": true,
      "allowFrom": [],
      "historyLimit": 10,
      "added_at": "2026-01-01T00:00:00Z"
    },
    "oc_zzz": {
      "name": "核心群",
      "mode": "smart",
      "requireMention": false
    }
  }
}
```

- `mode`: `"mention"` (respond to @mentions only) or `"smart"` (receive all messages)
- `allowFrom`: Optional list of user_id/open_id. Empty = all group members allowed. `"*"` = wildcard.
- `historyLimit`: Optional per-group context message limit (overrides `message.context_messages`)

### Markdown Card

Outgoing messages can be rendered as interactive cards with proper markdown formatting (code blocks, tables, headers, etc.):

```json
{
  "message": {
    "useMarkdownCard": true
  }
}
```

On by default. Note mobile display limitation: cards cannot be long-pressed to copy on mobile. Can be disabled via `node admin.js set-markdown-card off`. When enabled (cards cannot be long-pressed to copy on mobile). When enabled, messages containing markdown are auto-detected and sent as cards; plain text messages are sent normally. Falls back to plain text if card sending fails.

## Session Groups (multi-session Core)

With a zylos-core that supports multi-session, each inbound message carries a
session group, so every DM, group and group topic gets its own conversation
thread. Replies still go through the same `reply via` path; nothing changes on
the sending side (`scripts/send.js` and the endpoint format are unchanged).

| Conversation | Endpoint | Session group | Example |
|---|---|---|---|
| Private chat | `<chat_id>\|type:p2p...` | `dm-<chat_id>` | `dm-oc_0123456789abcdef0123456789abcdef` |
| Group (incl. quote/reply chains) | `<chat_id>\|type:group...` without `thread:` | `group-<chat_id>` | `group-oc_fedcba9876543210fedcba9876543210` |
| Group topic | `<chat_id>\|type:group...\|thread:<thread_id>` | `group-<chat_id>:topic-<thread_id>` | `group-oc_fedcba9876543210fedcba9876543210:topic-omt_0a1b2c3d4e5f6a7b` |

Core adds the `lark:` namespace (e.g. `lark:dm-oc_...`).

- These rules are fixed. Group names are Core's memory keys, so changing them
  would need a migration together with Core.
- Every group message with a `thread_id` gets its own topic group, in ordinary
  groups and topic groups alike. Quote/reply chains without a `thread_id` stay in
  the group. Threads inside a private chat are not split: one group per DM.
- Per-message endpoint parts (`msg`, `root`, `parent`) never affect the group.
- Ids are used verbatim, never truncated or hashed. On a multi-session Core, an
  endpoint that cannot be mapped (no or unknown `type:`, unexpected characters,
  name over 95 characters) is not sent to Core; the user is asked to try again
  later. It never falls back to the overall group. On an older Core no group is
  derived at all, so such an endpoint is sent exactly as before.
- The group is passed only if the installed Core lists `--session-group` in
  `c4-receive-options.json` (re-read on every message, so no restart is needed
  after a Core upgrade). Older Cores receive exactly the same arguments as before.
- If Core rejects a message, Core's raw text goes only to the component log. The
  user gets "Sorry, I couldn't take this message right now. Please try again
  later." when Core says nothing was stored, and "Sorry, this message may not
  have reached me. If you don't get a reply in a few minutes, please send it
  again." when Core cannot say or the outcome is unknown. If Core reports the
  message as already stored, nothing is sent and the typing indicator is
  cleared. A rejected message is never resent without its group. c4-receive is
  killed after 35s; a timeout counts as an unknown outcome (the "may not have
  reached me" notice, never resent). It is retried (once, after 2s) only when
  the process could not be started at all. Smart-mode messages without an @mention are handled the
  same way.

Look up the session group for an endpoint:

```bash
node ~/zylos/.claude/skills/lark/scripts/session-group.js "<endpoint>"
# prints e.g. group-oc_xxx:topic-omt_yyy (without "lark:"), exit 0
```

An endpoint with `|type:` (the `reply via` value, or `<chat_id>|type:p2p` /
`<chat_id>|type:group` for proactive sends) is mapped directly. A bare
`<chat_id>` is resolved to `dm-<chat_id>` or `group-<chat_id>` (never a topic):

- First from a local cache, `~/zylos/components/lark/chat-type-cache.json`
  (chat id -> `p2p`/`group`). The service records every inbound message's chat
  type there, and the script records each successful lookup. A missing or
  corrupt file counts as empty.
- On a cache miss, from Lark `im.chat.get` (`chat_mode`: `p2p` -> DM,
  `group`/`topic` -> group), with a 4s timeout so it fails cleanly before Core's
  6.5s limit for this query.
- If the lookup fails (API error, timeout, unknown `chat_mode`), it prints an
  error to stderr and exits 1 with empty stdout; nothing is guessed. Wrong
  argument count or an unmappable endpoint also exits 1 with empty stdout.

## Group Context

When responding to @mentions in groups, the bot includes recent message context
so Claude understands the conversation. Context is retrieved from logged messages
since the last response.

Configuration in `config.json`:
```json
{
  "message": {
    "context_messages": 10
  }
}
```

Message logs are stored in `~/zylos/components/lark/logs/<chat_id>.log`.

## Delayed Delivery

Lark re-pushes messages it could not deliver (for example after a connection
outage), sometimes hours later. When a message arrives more than
`message.delayed_delivery_minutes` (default 10) after it was sent, its text
starts with a notice:

```
Howard said: [delayed delivery: sent 2026-09-24 03:20 UTC, 7h05m ago] is the deploy done?
```

Answer such a message as one from that time: mention that it arrived late and
check whether it still needs an answer before acting on it. Set the value to
`0` to turn the notice off (read for every message, no restart needed):

```json
{
  "message": {
    "delayed_delivery_minutes": 10
  }
}
```

## Troubleshooting

### lark-cli credentials / logged-in users

On the host, `zylos add lark` and `zylos upgrade lark` sync `LARK_APP_ID` and `LARK_APP_SECRET` from `ZYLOS_DIR/.env` (default `~/zylos/.env`) into lark-cli. `lark-cli config init` is only re-run when the App ID, brand, `LARK_LANG` or the `.env` secret changed, or when lark-cli's encrypted secret store (`~/.local/share/lark-cli/master.key` + `appsecret_<appId>.enc`) is missing. When it runs, users logged in via `lark-cli auth login` for the same App ID are kept; a warning is printed if one is lost (e.g. the App ID changed — then run `lark-cli auth login` again).

Not detected automatically: someone ran `lark-cli config init` by hand with a **different secret for the same App ID** (or the store is damaged but still looks intact). `--as bot` then keeps failing. Note that `zylos upgrade lark` does **not** run the hooks when lark is already up to date ("lark is up to date"), so it cannot be used to repair this — run the sync directly instead. Force a full re-sync (logged-in users are still preserved):

```bash
ZYLOS_LARK_FORCE_CLI_INIT=1 node -e "import('$HOME/zylos/.claude/skills/lark/hooks/post-install-shared.js').then(m => m.syncCredentialsToLarkCli())"
```

The same command without the variable re-syncs normally, for example after fixing `LARK_APP_ID` and `LARK_APP_SECRET` in `ZYLOS_DIR/.env` (default `~/zylos/.env`) or after the store was deleted. Deleting `ZYLOS_DIR/components/lark/lark-cli-sync.json` also forces `config init` on the next sync run (that command, or the hooks of the next real lark upgrade).

### Group @mentions ignored (bot identity unknown)

Group @mention detection needs the bot's own `open_id`. It is fetched once at startup (`getBotInfo`) and cached in `config.json` as `bot.open_id` + `bot.app_id`; later starts use the cache immediately (ignored if `bot.app_id` differs from `LARK_APP_ID`). If the startup fetch fails and there is no usable cache, the first received message triggers exactly one more fetch; there are no further retries. While the identity is unknown, `[lark] ERROR bot identity unknown ...` is logged every 10 minutes and `curl -s localhost:3457/health` shows `botIdentity.status: "unknown"` (otherwise `cached` / `fetched`). Fix the network or credentials, then `pm2 restart zylos-lark`.

## Service Management

```bash
pm2 status zylos-lark
pm2 logs zylos-lark
pm2 restart zylos-lark
```
