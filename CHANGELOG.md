# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.8] - 2026-12-29

### Added
- Lark can run in a Core 1.4 component sandbox. User logins in lark-cli
  persist across sandbox restarts.

### Changed
- lark-cli now installs with the component.
- If `zylos component --help` lists `exec`, run
  `zylos component exec lark -- lark-cli …` in Host and
  Sandbox mode. On older Core in Host mode, keep using
  `lark-cli …` directly.
- When sending or downloading files through `component exec`, use
  `~/zylos/workspace/share/lark/`. Put files to send there, use
  relative paths in lark-cli, and find downloads there.

### Upgrade notes
- Sandbox mode requires Core 1.4.0 or later. If you run this component in a
  sandbox on an older Core, upgrade Core first. Host mode is unaffected by
  this version requirement.
- If both Lark and Feishu are installed, upgrade both components together.

## [0.4.7] - 2026-12-24

### Changed
- **App credentials from the Zylos environment** (#143). Load
  `LARK_APP_ID` and `LARK_APP_SECRET` from `ZYLOS_DIR/.env` (defaulting to
  `~/zylos/.env`) while preserving values already set in the process
  environment. The sandbox requests both variables.

### Fixed
- Deliver files embedded in incoming rich-text posts along with their text.
  Images, files, and folders share a ten-attachment limit. Downloads use
  distinct paths, and a failed attachment leaves the rest of the post
  deliverable. Smart groups without a bot mention receive metadata.
- **Environment proxy for direct Lark requests** (#145, related to #144).
  Token lookup and image, file, and audio transfers use Axios's default proxy
  handling, including environment proxy settings, when the component has no
  complete, enabled proxy configuration. Updated Axios to `^1.22.0`.
- **Environment proxy for the Lark WebSocket** (#147, related to #146).
  The WebSocket's HTTPS agent honors environment proxy settings, allowing the
  bot to connect through the sandbox proxy.

## [0.4.6] - 2026-12-15

### Changed
- **Shorter SKILL.md description** (#141). The description now carries only
  when to use the skill and what it covers (978 → 422 bytes) and names every
  bundled lark-cli module; the operating details stay in the skill body. Less
  of every session's context goes to this skill before it is loaded.

### Fixed
- **Data paths follow `ZYLOS_DIR`** (#137). The data directory resolves to
  `ZYLOS_DIR/components/lark`, falling back to `~/zylos/components/lark` as
  before; reads, saves, the config watcher, the install/upgrade hooks, the
  standalone PM2 working directory and logs, and the lark-cli sync marker all
  use it. The setup hint looks up the domain under the same root. Tests set
  their own `ZYLOS_DIR` so they no longer touch a real installation.

## [0.4.5] - 2026-12-13

### Added
- **Native C4 attachments** (#132). The component accepts C4 v1 stdin
  delivery and advertises `c4_capabilities.attachments` in SKILL.md, so a
  caption and its 1-10 attachments arrive in one delivery instead of Core's
  per-attachment fallback. All files are preflighted and uploaded before any
  message is sent (images up to 10 MB, files up to 30 MB). Images go with the
  first body chunk (rich-text post for plain text, card for Markdown, with a
  post fallback if Lark rejects the card); ordinary files follow as native
  file messages. Topic replies use parent with a root fallback. Message create
  and reply keep the Lark business code on HTTP 4xx (except 401/403/429) so
  these fallbacks can trigger. The argv and attachment-free stdin paths are
  unchanged.

### Fixed
- **C4 rejection notices sent from a topic thread now stay in that thread.**
  The TRY_LATER / MAYBE_LOST notice replied to `parent || root` (or the
  triggering message inside a thread) without `reply_in_thread`, unlike
  outbound sends since 0.4.3. Inside a topic thread, in DMs and groups, the
  reply now sets `reply_in_thread: true`. Reply targets are unchanged: a
  notice for a quote-reply is still a reply to the quoted message (in a DM
  too); messages outside a topic thread that have no parent/root still get a
  base send. (#119)
- **Successful attachment fallbacks are now explained in the log** (#135).
  When Lark rejects a card with a business error code (e.g. 230099) and the
  post fallback delivers it, or a rejected reply parent (e.g. recalled,
  230011) falls back to the topic root or, for a group mention, to a chat
  send, the sender logs the original rejection code, the
  fallback that worked and that the message was delivered once, and exits 0.
  Lark SDK errors from the API client now go to stderr (redacted as before),
  so for the service they appear in the PM2 error log instead of the out log.

### Changed
- **Install no longer asks for a Verification Token in the default websocket
  mode** (#124). `hooks/post-install.js` prompts for the Verification Token /
  Encrypt Key only when `transport` is `webhook`, and shows the long-connection
  console step otherwise; SKILL.md next-steps match. The webhook-without-token
  startup exit is unchanged.

## [0.4.4] - 2026-11-27

### Fixed
- **In-memory reply-context history no longer grows without bound.** Each
  new group chat or thread used to add a history key that was never
  removed for the life of the process. The history is now capped at
  `message.history_max_chats` keys (default 500, least-recently-used
  evicted) and keys idle for more than `message.history_idle_ttl_hours`
  (default 24, measured from the last recorded message or context read)
  are dropped by a lazy on-write sweep plus an hourly sweep. An evicted
  chat/thread lazy-loads its recent messages from the API again on next use.

## [0.4.3] - 2026-11-21

### Fixed
- **Replies to a DM sent inside a topic thread now land in that thread.**
  Previously every p2p reply was a base send, so when a user opened a topic
  thread in the DM and asked there, the answer showed up in the main DM view
  instead of the thread. When the endpoint carries `thread:`, text, card,
  image and file replies now go to `parent || root` with
  `reply_in_thread: true`. DMs without `thread:` are unchanged (base send).
  Group replies whose endpoint carries `thread:` now also send
  `reply_in_thread: true` (they already target a message in that thread).

## [0.4.2] - 2026-11-16

### Fixed
- **Group @mentions no longer stay silently ignored when the startup bot
  identity fetch fails (#102).** Previously `getBotInfo` ran once at startup;
  if it failed (e.g. the service started before the network), the bot's
  `open_id` stayed empty and every group @mention was treated as "not
  mentioned" until a manual restart. Now:
  - the bot identity cached in `config.json` (`bot.open_id`) is used
    immediately at startup when `bot.app_id` matches `LARK_APP_ID` (older
    configs without `bot.app_id` also use it); a successful fetch writes back
    `bot.open_id` + `bot.app_id`, and a fetched value replaces a different
    cached one;
  - if the startup fetch fails and there is no usable cached identity, the
    first received message triggers exactly one more `getBotInfo` call,
    awaited (up to 5s) before the mention check, so that message is not
    missed. Concurrent messages share the request; it is never repeated,
    whatever the result (at most 2 `getBotInfo` calls per process, no timed
    retries);
  - messages arriving while the startup call is still in flight share one
    bounded (5s) wait for it. If startup is still pending after that, the
    message is handled with the unknown identity (a group @mention counts as
    "not mentioned") and the next message uses the one-shot refetch; if
    startup fails within that wait, the same message uses the refetch right
    away and waits up to 5s more. A message waits at most two 5s windows
    (under 10s). `getBotInfo` itself is now bounded
    (10s timeout);
  - all identity readers share one object, so a recovery applies without a
    restart (`src/lib/bot-identity.js`). `scripts/send.js` applies the same
    `bot.app_id` check to the cached `bot.open_id` it uses for self-mention
    suppression.
- **Secrets no longer reach the service logs.** When the tenant-access-token
  request failed (e.g. `ECONNREFUSED`), the SDK's default logger printed the
  whole AxiosError to `out.log`, including `config.data` with the plaintext
  `app_secret`. Every SDK client (`Client`, `WSClient`, `EventDispatcher`) now
  gets a redacting logger with the same `[error]:` / `[info]:` format, and the
  service and `scripts/send.js` wrap `console` with the same redaction
  (`src/lib/redact.js`). Log arguments are formatted into one line first and
  then redacted, so `console.log('token=%s', v)` and `('[x] token:', v)` are
  masked too. Axios errors are logged as name, message, code, method, url,
  status, cause and redacted response data (no raw config/request/headers);
  AggregateError `errors` and URL objects are kept (redacted). Values of
  secret keys (`app_secret`, access/refresh tokens, `Authorization` with any
  scheme, `encrypt_key`, `verification_token`, `ticket`, `secret_key`,
  `api_key`, `private_key`, ...) are masked in nested objects, JSON strings,
  query strings (also percent-encoded) and `Bearer` headers, as are
  standalone tokens in either Lark shape (legacy `t-`/`u-`/`a-`/`ur-` plus at
  least 30 characters including a digit, not inside paths; and JWS-shaped
  `eyJ…` header.payload.signature values such as current OAuth v2 user and
  refresh tokens, which have no prefix) and the configured secret values
  themselves. The bare `token` key stays masked (it carries the verification
  token in v1 event callbacks). Log copies are
  bounded (first 100 items per array/object with a "… N more" marker, depth
  6, 5000 values in all) and shared references are copied once (never as a
  depth-truncated copy at a shallower level), so large payloads no longer
  slow logging down. Copies keep class names, symbol keys and the
  `[cause]` / `[errors]` presentation; DESIGN.md lists the remaining
  differences from plain `util.format` output. `admin.js show` masks the same
  secret fields (`bot.encrypt_key`, `bot.verification_token`) and prints the
  rest of the config unchanged.

### Added
- While the bot identity is unknown, an error is logged every 10 minutes
  (log only, no requests), and `/health` reports
  `botIdentity: { status: cached | fetched | unknown, since, attempts, refetchUsed }`.
- The SDK's `Cannot destructure property 'tenant_access_token'` error now
  carries a hint (tenant token fetch failed: network unreachable or bad app
  credentials).

## [0.4.1] - 2026-11-16

### Fixed
- **Install/upgrade no longer wipes lark-cli logged-in users (#112).**
  `syncCredentialsToLarkCli()` used to run `lark-cli config init` on every
  install and upgrade, which rewrites `~/.lark-cli/config.json` with
  `users: []` and silently dropped identities authorized via
  `lark-cli auth login`. Now `config init` is skipped when lark-cli is already
  configured with the same appId / brand / lang and the same secret (compared
  via a salted HMAC in `~/zylos/components/lark/lark-cli-sync.json`, mode
  0600; lark-cli's keychain is never read). When init does run (first run
  after this upgrade, secret rotation, lang change, ...), the users of the
  same appId (plus `defaultAs` / `strictMode` and the workspace
  `strictMode` / `riskControl`) are restored afterwards with an atomic write;
  users are never carried over to a different appId. The restore also runs
  when `config init` exits non-zero after saving (lark-cli probes the app
  after writing config.json), then the error is rethrown. A warning is printed if
  a user identity present before the sync is missing after it
  (`hooks/post-install-shared.js`).
- The skip also requires lark-cli's local encrypted secret store to still be
  present (Linux: `~/.local/share/lark-cli/master.key` and
  `appsecret_<appId>.enc`, or under `$LARKSUITE_CLI_DATA_DIR/lark-cli`; on
  macOS/Windows, where lark-cli uses the OS keychain, `config init` always
  runs), so a missing or truncated store is re-created on the next sync (the
  next real `zylos upgrade lark`, or the one-line sync command in SKILL.md →
  Troubleshooting; `zylos upgrade lark` skips hooks when already up to date).

### Added
- `ZYLOS_LARK_FORCE_CLI_INIT=1` forces `lark-cli config init` during the
  credential sync (logged-in users are still preserved); deleting
  `~/zylos/components/lark/lark-cli-sync.json` has the same effect on the next
  sync run (the SKILL.md command, or the next real upgrade). Needed when the
  secret for the same App ID was changed by hand with `lark-cli config init`,
  which the sync cannot detect. See SKILL.md
  → Troubleshooting.

## [0.4.0] - 2026-11-10

### Added
- **Session groups for multi-session zylos-core.** Each inbound message is
  passed to `c4-receive` with `--session-group`, derived only from its
  endpoint: `dm-<chat_id>` for private chats (threads not split),
  `group-<chat_id>` for groups (quote/reply chains included), and
  `group-<chat_id>:topic-<thread_id>` for group messages with a `thread_id`.
  Core adds the `lark:` namespace. The rules are fixed: group names are Core's
  memory keys. Ids are used verbatim; an endpoint that cannot be mapped is not
  sent and the user is asked to try again later (never the overall group).
  The option is passed only when the installed Core lists it in
  `c4-receive-options.json` (re-read on every message); on older Cores no
  session group is derived at all, so they receive exactly the same arguments
  as before and no endpoint is rejected for lacking a group (`src/lib/session-group.js`,
  `src/lib/c4.js`, `src/lib/endpoint.js`).
- `scripts/session-group.js <endpoint>` prints the session group for an
  endpoint (exit 0), or exits 1 with empty stdout for bad input. A bare
  `<chat_id>` without `|type:` (as used for proactive sends) maps to
  `dm-<chat_id>` or `group-<chat_id>` (never a topic). The type comes from a
  local cache (`~/zylos/components/lark/chat-type-cache.json`, written for
  every inbound message and after each successful lookup; a missing or
  corrupt file counts as empty), or on a cache miss from Lark `im.chat.get`
  (`chat_mode` `p2p` -> DM, `group`/`topic` -> group) with a 4s timeout, under
  Core's 6.5s limit for this query. If the lookup fails the script logs to
  stderr and exits 1 with empty stdout; DM vs group is never guessed. This
  fixes proactive sends to a bare chat id failing on a multi-session Core
  (`src/lib/session-group.js`, `src/index.js`, `src/lib/chat.js`).
- SKILL.md proactive-send examples use `<chat_id>|type:p2p` /
  `<chat_id>|type:group`. Older Cores accept them, and `scripts/send.js` sends
  them as plain messages to the chat, as before. With `|type:group`, a plain-text
  `@name` is turned into a real mention, as in group replies.

### Changed
These also apply on older Cores:
- A `c4-receive` that exceeds the 35s timeout is killed and treated as an
  unknown outcome: the user is told the message may not have arrived and it
  is not resent (previously it was retried, which could duplicate a message
  Core had already stored).
- Only a `c4-receive` that could not be started is retried (once, after 2s).
  Any other failure without a structured result is not resent; the user is
  told the message may not have arrived.
- Rejection notices are two fixed English sentences: "Sorry, I couldn't take
  this message right now. Please try again later." (not stored) and "Sorry,
  this message may not have reached me. If you don't get a reply in a few
  minutes, please send it again." (outcome unknown).
- `c4-receive` is resolved from `$ZYLOS_DIR` (default `$HOME/zylos`) and run
  with the current Node binary (`process.execPath`) instead of `node` from
  `PATH`.
- An endpoint that cannot be mapped to a session group (no or unknown
  `type:`, unexpected id characters, name over 95 characters) is not sent to
  `c4-receive`; the user gets the "Please try again later." notice. Inbound
  endpoints always carry `type:p2p`/`type:group` and `oc_` ids, so this is not
  expected in practice.

### Fixed
- Core's raw error text is no longer sent to Lark users; it only goes to the
  component log.
- A rejection that Core reports as already stored (`error.persisted`
  non-empty) no longer shows an error to the user; the typing indicator is
  cleared and the group context cursor advanced.
- When the retry also failed without a structured result, the user got no
  reply and the typing indicator stayed; the user now gets the "may not have
  reached me" notice.

## [0.3.13] - 2026-09-25

### Fixed
- **Half-open WebSocket connections are now detected and recovered by a
  controlled process restart** (`src/lib/transport/websocket.js`). The SDK
  `WSClient` pings every server-provided interval (120s) but never times out
  on a missing pong, so a socket that stayed OPEN without close/error while
  delivering no frames went undetected until a manual restart. The transport
  now tracks pong receipt and, once a pong has been seen and then none arrives
  within `ws_pong_timeout_sec` (default 3 x ping interval), logs an ERROR,
  closes the client, runs a graceful shutdown (HTTP server, caches, log flush)
  and exits with code 75 so PM2 restarts the process (hard exit deadline 4s).
  - Recovery deliberately does not build a new `WSClient` in-process:
    node-sdk 1.59.0 `close()` cannot cancel an in-flight `reConnect()` and
    leaks a `DataCache` interval per client, so only process exit cleans up.
    Exactly one `WSClient` exists per process.
  - Anti-loop safeguards: never restarts if no pong was ever observed in the
    process (one-time WARN instead); cross-process rate limit of at most 3
    restarts per 30 minutes, persisted atomically (complete writes; short writes fail closed) in
    `~/zylos/components/lark/ws-restart-state.json` and serialized by an
    exclusive lock file (`O_EXCL`, async acquisition with 2s timeout, no
    automatic stale-lock takeover); a corrupt/unreadable state file, an
    unwritable state dir or an unavailable lock refuses the restart
    (fail-closed) and the watchdog stays in monitoring mode.
  - A lock left behind by a crash blocks watchdog restarts until removed
    manually. It is reported at startup and while blocked (ERROR at once,
    then after 5/30/60 min, then hourly) with lock path, holder state/pid,
    age and an error-specific recovery hint (stop / verify / remove / start
    when the holder may be a live zylos-lark incl. this process; verify then
    remove for a dead or unidentifiable holder; path fixes for a broken data
    dir), plus one line when released. A failed lock initialization never
    unlinks by path.
  - Pong detection wraps the WSClient instance's `handleControlData`
    (coupled to node-sdk 1.59.0 internals).
  - New logs: `ws pong late` (WARN), `ws half-open detected` (ERROR),
    `ws restart: exiting with code 75`, `ws previous watchdog restart at ...`,
    and a 30-minute `ws heartbeat ok` summary.
  - `/health` adds `lastPongAt`, `lastPongAgeSec`, `pongCount`,
    `restartPending`, `restartSuppressed`, `restartSuppressedReason`,
    `restartsInWindow`, `lastRestartAt`, `lastRestartReason`, `lockPath`,
    `lockState`, `lockAgeSec`, `lockOwnerPid`, `lockError`,
    `restartBlockedSince`, `recoveryHint` (lock fields from one fresh
    observation per request), `currentBlockedEpisode` (watcher state) and
    `lastBlockedEpisode` (last finished episode).

### Added
- Optional config `ws_pong_timeout_sec` (seconds; `0` disables watchdog
  restarts while keeping monitoring; minimum 30).
- Tests with the real node-sdk `WSClient` against a loopback fake Lark server,
  in-process and as real child processes restarted by a PM2 stand-in, plus a
  concurrent-acquisition regression (8 real processes, 1 slot, exactly 1 wins).

## [0.3.12] - 2026-08-27

### Added
- **Plain-text `@name` mentions are now auto-assembled into real Lark mentions
  on the outbound send path** (`assembleMentions` in `src/lib/at-mention.js`,
  wired into `sendText` before the text/card fork). Previously only pre-formed
  `<at user_id=...>` tags were converted; a bare `@显示名` the model wrote reached
  Lark as literal text and notified nobody. Names resolve to
  `<at user_id="ou_xxx">Name</at>` from two sources, registry-first:
  - an inbound-derived name→open_id registry (`mention-registry.json`, zero-API,
    cross-chat), and
  - a per-chat group-member roster fetched on demand via `listChatMembers` and
    cached (`roster-cache/<chatId>.json`) — so even someone who has never spoken
    in the group can be @-mentioned (the gap the registry alone left).
  - Scope is deliberately narrow (owner decisions): single-person **group**
    mentions only — no `@all`/`@everyone`/`@所有人` broadcast (left as literal
    text), no p2p DMs, no bot self-mention.
  - Best-effort and never blocks a send: an unresolved name passes through as
    plain text. A literal `@ou_...` open_id is wrapped directly. Matching is
    exact, registry-first on name collision. Fenced/inline code and existing
    `<at>` tags are protected spans. A no-permission roster result is cached
    permanently to avoid repeat `listChatMembers` calls.

## [0.3.11] - 2026-08-10

### Fixed
- **@-mentions in markdown messages now actually notify their target.** Lark
  accepts two different @-mention syntaxes and which one is valid depends on the
  message type: text messages take `<at user_id="ou_xxx">Display Name</at>`,
  while interactive cards take `<at id=ou_xxx></at>` (bare id, no display name).
  `sendText` routes any message containing markdown through the card path, but
  `sendCardChunk` handed the chunk to the card builder verbatim, so a
  text-format mention reached a builder that does not understand `user_id` and
  rendered as literal text while notifying nobody. Messages without markdown
  were unaffected, which is why this looked intermittent — the same mention
  worked or silently failed depending on whether the body happened to contain
  any formatting. `sendCardChunk` now converts text-format mentions to card
  format first (new `src/lib/at-mention.js`).
  - The conversion is deliberately broader than the double-quoted form: a
    single-quoted or bare id, and additional attributes beside `user_id`, are
    all handled, since matching only the narrow form leaves those mentions
    silently broken in exactly the same way.
  - Fenced and inline code spans are skipped, so a message documenting the
    mention syntax does not get its own code sample rewritten.
  - Already-card-format tags carry no `user_id` and are left untouched, making
    the conversion idempotent; an empty `user_id` is left as-is rather than
    emitting a broken `<at id=></at>`.
  - Verified live against a real Lark client on both paths (no-markdown control
    and markdown/card), in both a 1:1 DM and a group — groups take the
    `chooseReplyTarget` reply-to branch that DMs skip.

## [0.3.10] - 2026-08-04

### Fixed
- **Merge-forwarded (合并转发) messages now read as their actual content
  instead of a bare `[merge_forward message]` placeholder**. Lark's
  `im.message.receive_v1` event for a forwarded chat record carries no real
  content in `message.content` — the child messages have to be fetched with a
  separate `im.message.get` call on the same `message_id`, which returns the
  forward wrapper plus every forwarded message already flattened across
  forward levels. `extractMessageContent` now awaits this fetch for
  `msg_type: merge_forward` and renders each child as `sender: text`, reusing
  the same per-type text extraction as quoted-message fetching (factored out
  into `parseMessageItemText`). `extractMessageContent` is now async; its one
  call site already runs inside an async handler.
- **Sender names in merge-forwarded/quoted messages now resolve against the
  same user-id namespace as the rest of the bot** — `im.message.get` now
  requests `user_id_type: 'user_id'` for both the merge-forward fetch and the
  quoted-message fetch. Previously it defaulted to `open_id`, which never
  matched the name cache (keyed by `user_id`, populated from webhook events
  and from `preloadGroupMembers`'s `im.chat.members` calls), so senders whose
  name the bot had already learned still showed as a raw open_id.
- **`parseMessageItemText` no longer crashes on a nested forward-of-a-forward**
  — `body.content` for a `merge_forward`-typed child item is not guaranteed
  to be JSON (observed as the literal string `"Merged and Forwarded Message"`
  from a cross-tenant source); the JSON parse is now wrapped so it falls back
  to `{}` instead of throwing.
- **Interactive/card child messages inside a merge-forwarded conversation no
  longer degrade to the generic `[interactive message]` placeholder** — the
  merge-forward fetch now also requests `card_msg_content_type:
  'user_card_content'`, the same param `fetchQuotedMessage` already used, so
  `extractInteractiveText` gets the original Schema 2.0 card JSON (with
  `body.elements`) instead of the transformed read-back form that drops it.
- **Security: a merge-forwarded message no longer fetches its content before
  the DM/group access gate runs** — `extractMessageContent`'s `merge_forward`
  case previously awaited `fetchMergeForwardContent` (a live `im.message.get`
  call) unconditionally at the very top of `handleMessageEvent`, before the
  DM allowlist, group-disabled, group-allowlist, and sender-allowFrom checks.
  A message from a rejected/ignored sender or chat still triggered that
  outbound call, and its first 50 characters still reached the console log.
  The fetch is now deferred (`extractMessageContent` returns a
  `deferredMergeForwardId` marker with no network call) and only resolved via
  the new `resolveMergeForwardText()` immediately after the relevant DM/group
  gate passes, in both the p2p and group branches.

## [0.3.8] - 2026-07-23

### Fixed
- **Interactive `div` / field-layout cards now read as text instead of just
  `[card] <title>`**. A card whose text lives in the `div` CONTENT component's
  `fields[]` (each field carrying its own `{tag: lark_md|plain_text, content}`),
  e.g. an approval / application card, was surfaced to the agent as only its
  title. `extractInteractiveText` walked `markdown` and `div.text` but never
  `div.fields[].text.content`, so all field text was dropped. The walker is now
  recursive and reads `div.fields[]`, `column_set → columns → elements`, `note`
  containers and `action → button` text, across the Schema 2.0 (`body.elements`),
  original `user_dsl`, and legacy/Schema 1.0 top-level `elements[]` shapes. The
  message read paths already request `card_msg_content_type: user_card_content`,
  so the full card JSON was already being fetched — only the extraction was
  incomplete. Note: values a user *submits* into interactive input widgets
  (`form_value`) are not carried in the message body and are unaffected by this
  change (they arrive via the card-action callback to the card's owning app).
  The walk is depth- and node-bounded (`MAX_CARD_WALK_DEPTH`/`MAX_CARD_WALK_NODES`)
  so a pathologically deep or huge card can neither overflow the call stack nor
  spin — it stops, logs once, and returns the text gathered so far (parsed card
  JSON is acyclic and size-capped, so this is belt-and-suspenders on top of the
  existing try/catch). Extracted into a pure, unit-tested `src/lib/card-text.js`. Official div/text
  component reference: <https://open.larksuite.com/document/common-capabilities/message-card/message-cards-content/embedded-non-interactive-elements/text>.

## [0.3.9] - 2026-08-03

### Changed
- **Bundled lark-cli install target**: `larkCli.version` bumped 1.0.69 → 1.0.81.
  Minimum-version semantics unchanged: machines already at or above the pin
  are untouched; machines below it (or without lark-cli) are brought to
  1.0.81. Checked upstream's v1.0.70–v1.0.81 changelog for new sub-skill
  categories — none added, so `EXPECTED_SUB_SKILLS` stays at the same 27
  entries and sub-skill docs are re-fetched to the matching v1.0.81 tag via
  the version marker.

## [0.3.7] - 2026-07-23

### Fixed
- **p2p DM silent message drop**: outbound replies in a 1:1 DM were reported
  as sent but never appeared for the recipient. The send routing in
  `scripts/send.js` called the reply APIs (`replyToMessage` /
  `replyMarkdownCard`, backed by Lark `im.message.reply`) whenever the
  reply-via endpoint carried a `root:`/`parent:` — which also happens in p2p
  DMs. Lark returned `code:0` (success), but a threaded/quoted reply is not
  surfaced in the 1:1 main DM view, so the message was invisible. Because the
  API reported success, the existing `sendMessage` fallback (which only fires
  on failure) never triggered → a silent drop. Reply-to (threaded/quoted)
  sends are only meaningful in **groups**; p2p DMs now ALWAYS use the base
  `sendMessage` / `sendImage` / `sendFile` to the chat id. Applied
  consistently across all four send paths (text, card, image, file). Group
  reply-to behavior (@mention / thread continuation) is unchanged. The
  reply-target decision is now a pure helper (`src/lib/reply-target.js`) with
  unit tests.

## [0.3.6] - 2026-07-14

### Changed
- **Bundled lark-cli install target**: `larkCli.version` bumped 1.0.59 → 1.0.69.
  Minimum-version semantics unchanged: machines already at or above the pin
  are untouched; machines below it (or without lark-cli) are brought to
  1.0.69, and sub-skill docs are re-fetched to the matching v1.0.69 tag
  via the version marker.
- **Lark international only across all surfaces**: SKILL.md, README
  (English and Chinese), npm package metadata (description/keywords),
  post-install console output, CLI help text, and DESIGN.md now describe
  the Lark international channel only — Feishu (飞书) dual-branding
  removed. Feishu (China) is served by the separate `feishu` component;
  a single disambiguation pointer is kept in the SKILL.md frontmatter
  description and the Chinese README. Setup docs and console output now
  reference only open.larksuite.com.
- **SKILL.md — prefer user identity for lark-cli content ops**: added a
  prominent note in the lark-cli identity section: default to `--as user`
  (OAuth-authorized, 7-day rolling refresh token) for content operations
  (docs, wiki, drive, sheets, Base) — bot identity is not in any knowledge
  space and lacks drive scopes, so bot-identity queries silently find
  nothing. Bot identity remains appropriate for IM messaging operations.

## [0.3.5] - 2026-07-04

### Fixed
- **File upload**: `uploadFile()` now uses `createReadStream` instead of
  `readFileSync` — the SDK's form-data needs a stream for proper
  filename/content-type. Fixes `"Failed to upload file: undefined"` for
  .docx, .pptx, and other file types.
- **File type inference**: `inferFileType()` maps extensions (`.pptx`→`ppt`,
  `.docx`→`doc`, `.xlsx`→`xls`, etc.) instead of hardcoding `'stream'`.
- **SDK response parsing**: handle both `{file_key}` and `{data: {file_key}}`
  shapes for compatibility with newer SDK versions.

### Changed
- SKILL.md description trimmed under 1024 chars (1000→941)
- Added `[MEDIA:...]` must-be-only-content constraint to SKILL.md

## [0.3.4] - 2026-06-29

### Fixed
- **Group context chronological sort**: `logMessage` now normalizes bare
  epoch-millis timestamps (from `event.header.create_time`) to ISO 8601
  before storing. Previously `Date.parse("1782657780678")` returned `NaN`,
  causing all real-time inbound messages to collapse to sort key `0` and
  get trimmed by `slice(-count)`, leaving the context window dominated by
  bot replies and stale lazy-loaded entries (#89).
- **Quoted message file/image/audio metadata**: `fetchQuotedMessage` now
  handles `file`, `image`, and `audio` message types with full metadata
  (`file_key`, `file_name`, `image_key`, `msg_id`) instead of falling
  through to `[file message]` / `[image message]` / `[audio message]` (#89).

### Added
- **Media (video) and sticker support**: both `extractMessageContent`
  (inbound path) and `fetchQuotedMessage` (quoted message path) now handle
  `media` and `sticker` message types, outputting structured metadata
  instead of generic `[media message]` / `[sticker message]`.
- **SKILL.md module index**: added `lark-note` (meeting notes / 纪要) and
  `lark-apps` (Miaoda/Spark app development) to the module index table.
  Updated module count from 25 to 27 to match `EXPECTED_SUB_SKILLS`.

## [0.3.3] - 2026-06-28

### Changed
- **Version-aware lark-cli upgrade**: install and upgrade hooks now compare
  the installed `lark-cli` version against the target declared in
  `package.json` (`larkCli.version`) and only upgrade when behind, instead
  of skipping whenever any version is already present. Sub-skills installed
  via `xc-skills` are tracked with a `.lark-cli-version` marker file and
  re-fetched when the target advances. Future lark-cli bumps require only a
  one-field change in `package.json`.
- **lark-cli target bumped `1.0.41` → `1.0.59`**: `EXPECTED_SUB_SKILLS`
  updated from 25 → 27 entries (adds `lark-apps`, `lark-note`) to match
  the upstream v1.0.59 bundle set.

## [0.3.2] - 2026-06-09

### Fixed
- **Interactive (markdown) cards now resolve their content on all three
  message paths** instead of coming through as `[interactive message]`.
  When Lark pushes or returns a card it transforms it and drops the
  markdown body from the top-level fields — the rendered form left in
  `elements[]` is often just an image. `extractInteractiveText` now also
  reads the original card preserved under `user_dsl` (a JSON string of
  `{ body: { elements: [...] }, schema }`), which is the only source
  available on the inbound webhook push (it has no API call to attach a
  parameter to). The element-walking logic is factored into a shared
  `walkSchema2Elements` helper, and diagnostic logging is restored for
  unrecognized card schemas (#87).

### Added
- **`card_msg_content_type: 'user_card_content'` on the history
  (`listMessages`) and quoted (`fetchQuotedMessage`) fetch paths.** This asks
  the API to return the **original card JSON** (the Schema 2.0 card as sent,
  with `body.elements[...]`) rather than the transformed/rendered form, whose
  top-level `elements[]` drops the markdown body. The API does not resolve the
  card to plain text — it returns the original card JSON, which carries
  `body.elements` that the same `extractInteractiveText` then reads. Combined
  with the inbound `user_dsl` fix, all three card paths — inbound push,
  history context, and quoted reply — now extract content correctly (#87).

## [0.3.1] - 2026-05-27

### Security
- **Cleared 9 npm production-dependency vulnerabilities** (6 moderate,
  2 high, 1 critical) reported by `npm audit --omit=dev`. Affected
  packages: `protobufjs` (critical: code execution, prototype pollution,
  DoS), `axios` (high: SSRF, prototype pollution, header injection, and
  13 others), `@protobufjs/utf8`, `follow-redirects`, `qs`, `body-parser`,
  `express`, `ws` (moderate). After fix: `npm audit` reports 0
  vulnerabilities (#82).

### Changed
- **`axios` direct dep bumped `^1.6.0` → `^1.16.0`**, plus a
  package.json `overrides` entry forces the entire dependency tree —
  including `@larksuiteoapi/node-sdk@1.59.0`, which declares `axios
  ~1.13.3` — onto `^1.16.0` as well. The SDK keeps running on its
  current minor (1.59.0) and resolves a single deduped `axios@1.16.1`
  rather than being downgraded to 1.56.1 by `npm audit fix --force`.
- All other affected indirect deps were upgraded through the safe
  `npm audit fix` path (no breaking changes).

## [0.3.0] - 2026-05-27

### Compatibility

- **Requires zylos-core > 0.5.0** (0.5.0 itself is not enough). The
  post-upgrade hook checks the installed core version on first run and
  aborts with a clear message if the core is 0.5.0 or older. Unknown /
  unparsable core versions also abort (fail-closed). Run
  `zylos upgrade --self` first, then `zylos upgrade lark` (#78).

### Added
- **Bundled lark-cli integration**: `npm install -g @larksuite/cli@1.0.41`
  runs automatically during install/upgrade. The 25 lark-cli sub-skills
  (lark-im, lark-contact, lark-doc, lark-sheets, lark-slides,
  lark-markdown, lark-drive, lark-wiki, lark-whiteboard, lark-base,
  lark-calendar, lark-task, lark-mail, lark-approval, lark-attendance,
  lark-okr, lark-vc, lark-vc-agent, lark-minutes,
  lark-workflow-meeting-summary, lark-workflow-standup-report,
  lark-event, lark-openapi-explorer, lark-skill-maker, lark-shared) are
  installed under `references/` via
  `npx xc-skills add github:larksuite/cli#v1.0.41`, and LARK_APP_ID /
  LARK_APP_SECRET are pushed into lark-cli's keychain via
  `lark-cli config init`. All three steps are idempotent (#78).
- `src/lib/lark-cli-bridge.js` with test coverage — helper library
  exposing `runLarkCli()` and `notifyOwnerAuthRequired()` for Node code
  that needs to invoke lark-cli programmatically. **Not on the default
  call path**: agents invoke lark-cli via shell and handle auth errors
  themselves; the bridge is provided for future Node-side integrations
  (#78).

### Changed
- **Message envelope format**: the `<sender> said:` label has moved
  from the outer envelope into `<current-message>`. The outer line now
  contains only the channel marker (e.g. `[Lark GROUP:xxx]`), and the
  current message body becomes
  `<current-message>\n<sender> said: <text>\n</current-message>`. This
  removes the ambiguity where `said:` appeared to label the whole
  envelope including `<group-context>`. Affects both DM and group
  messages; `<thread-context>`, `<replying-to>`, and `<smart-mode>`
  blocks unchanged.
- **`SENDER_NAME_TTL` extended from 10 minutes to 1 hour.** Reduces
  frequency of cache misses that hit `contact.user.get` — that endpoint
  often fails with `41050 no user authority error` on cross-tenant or
  out-of-visibility users, which configuring per-scope visibility in
  the Lark console does not always resolve. Longer TTL reduces both
  background API load and visible-ID fallback windows.
- **lark-cli upstream pinned to `v1.0.41`**: both `npm install -g
  @larksuite/cli` and `npx xc-skills add github:larksuite/cli` now
  include explicit version selectors. A single `LARK_CLI_VERSION`
  constant in `hooks/post-install-shared.js` drives both; bumping the
  upstream version is a one-line change. `xc-skills` tool itself
  remains `@latest`.

### Fixed
- Post-upgrade hook now backs up `config.json` to
  `config.json.backup.<ISO-timestamp>` before mutation and uses atomic
  write (temp + rename with unique suffix and failure cleanup) for the
  new config (#78).
- `installLarkCliSkills` now audits all 25 expected sub-skills instead
  of probing a single `lark-im/SKILL.md` file. Partial-install state
  (aborted prior run, manually removed folders) is repaired instead of
  silently skipped, and a post-install verification ensures the repair
  succeeded (#78).
- **User name resolution under cache expiry**: previously, after
  `SENDER_NAME_TTL` expired and `getUserInfo` returned a non-throw
  failure (e.g. code 41050), `resolveUserName` fell back to the raw
  `user_id` / `open_id` and `<group-context>` rendered an opaque ID
  like `[662g9179]`. The stale-cache fallback that already existed in
  the `throw` path is now applied to all failure paths, so the cached
  name is preferred over the raw ID; the ID is used only when no cache
  history exists for the user.
- **`_preloadedGroups` lifetime**: replaced the permanent `Set` marker
  with a `Map<chatId, lastPreloadAt>` and a `PRELOAD_TTL` of 1 hour.
  Previously, once a group had been preloaded it could never be
  re-preloaded, so expired user cache entries had no recovery path
  even though the `im.chat.members` endpoint (which does not need
  contact visibility) was available. Each group now re-preloads at
  most once per hour.
- **Preload skipped expired entries**: `preloadGroupMembers` used
  `!userCacheMemory.has(memberId)` to decide whether to update the
  cache. `Map.has()` returns true for expired entries (entries are
  never physically deleted), so the loop body was a no-op after the
  first run. The condition is now `!existing || existing.expireAt <= now`
  so preload genuinely reseeds the cache after entries expire.
- **Preload ordering**: `preloadGroupMembers` now runs before
  `logMessage` in the `@mention` / smart group branch. The first
  message in a fresh group previously logged as `[user_id]` because
  the cache was empty when `resolveUserName` first ran; now the cache
  is warm before `resolveUserName` is invoked. No change to the
  no-`@mention` pass-through branch.

### Removed
- Reverted in-config `_legacy_*` field injection introduced in 7cd2090
  (`_legacy_whitelist`, `_legacy_group_whitelist`,
  `_legacy_message_max_length`) in favor of whole-file backups; the
  original config schema is preserved. Pre-existing `_legacy_*`
  references in main are untouched (#78).

## [0.2.3] - 2026-04-13

### Fixed
- CLI `messages` command now displays in chronological order (oldest first) instead of reverse
- CLI `messages` command now resolves sender open_id to real names via group member lookup (#74)
- CLI `messages` command replaces `@_user_N` mention placeholders with real display names (#74)
- CLI `members` command defaults to `user_id` format for consistency with webhook path (#74)
- Webhook `preloadGroupMembers` now explicitly requests `user_id` format to match event sender IDs (closes #73)

## [0.2.2] - 2026-04-02

### Fixed
- Markdown-card auto-detection now preserves plain text replies as normal text messages while still rendering markdown content as interactive cards (#69)
- Runtime config loading now preserves nested `message.useMarkdownCard` defaults for partial configs (#69)
- Webhook message deduplication extracted into a dedicated helper with regression coverage for issue #68 (#70)

### Security
- Resolved the `path-to-regexp` audit alert in the Express dependency tree (#70)

## [0.2.1] - 2026-03-26

### Fixed
- Chronological ordering in group context windows (#66)
- Cursor update to only advance after successful C4 delivery (#66)
- onSuccess callback in retry-success branch to ensure cursor advances (#66)

## [0.2.0] - 2026-03-23

### Added
- WebSocket long connection support via `transport: "websocket"` config (default)
- Configurable API domain via `domain: "feishu" | "lark"` config
- Richer `/health` endpoint with domain, transport, connection state, and uptime

### Changed
- Pinned `@larksuiteoapi/node-sdk` to 1.59.0
- Added PM2 `kill_timeout: 5000` for graceful WebSocket shutdown
- `verification_token` only required in webhook mode

### Known Issues
- SDK node-sdk#177: WSClient timer leak on excessive reConnect calls. Mitigated by relying solely on autoReconnect (never calling reConnect externally) + PM2 process-level recovery.

## [0.1.11] - 2026-03-17

### Added
- Voice message transcription support via optional voice-asr skill (#61)
  - DM: all voice messages processed when voice-asr is installed; graceful "not supported" reply when not installed
  - Group (smart mode): only when @mentioned; group (allowed mode): all voice messages
  - Loading reaction shown during transcription; removed on completion
  - Transcription via `~/zylos/bin/transcribe`; voice messages forwarded as `[Voice] <text>`
  - Temp audio files cleaned up after transcription

### Fixed
- Audio download API: use `type=file` instead of `type=audio` (the latter returned error 234001) (#61)

## [0.1.10] - 2026-03-08

### Added
- Extract text from interactive card messages (#58)
  - Support Schema 2.0 cards (body.elements with markdown, div, plain_text, column_set)
  - Support legacy/API-transformed format (flattened 2D array with text, lark_md tags)
  - Filter whitespace-only content from API-transformed Schema 2.0 cards
  - Fall back to card title (both top-level and header.title.content paths)
  - Applied to webhook messages, quoted message resolution, and group context

## [0.1.9] - 2026-03-02

### Security
- Bump axios 1.13.4 → 1.13.6 (high: DoS via `__proto__` in mergeConfig) (#53)
- Bump qs 6.14.1 → 6.14.2 (low: arrayLimit bypass in comma parsing) (#53)

### Changed
- Add release process guidelines to CLAUDE.md (#54)

## [0.1.8] - 2026-03-02

### Changed
- Use stdin form for c4-send examples in SKILL.md (#51)

## [0.1.7] - 2026-02-26

### Added
- DM policy model: `dmPolicy` (open/allowlist/owner) with `dmAllowFrom` list, replacing legacy whitelist
- On-demand media download script (`scripts/download.js`) for image/file retrieval by resource key
- Markdown card rendering for outgoing messages (`message.useMarkdownCard` in config.json, default: true)
- Auto-detects markdown content (code blocks, headers, bold, lists, tables) and sends as interactive card
- Falls back to plain text if card sending fails
- DM rejection message for non-allowed users
- Group rejection messages for unauthorized @mentions and disabled group policy

### Changed
- Legacy whitelist config auto-migrated to dmPolicy on upgrade (post-upgrade hook)
- Legacy admin commands (`list-whitelist`, `add-whitelist`, etc.) aliased to new dmPolicy commands
- `useMarkdownCard` defaults to true on install and upgrade

## [0.1.6] - 2026-02-20

### Added
- Split log files by thread for audit trail isolation

### Fixed
- Bind webhook server to 127.0.0.1 (security: prevent direct port exposure)
- Path traversal protection in log paths and media downloads
- Config watcher: null filename handling, directory-based watcher, reload timer cleanup
- Admin CLI: complete validation and policy enum alignment
- Guard against malformed webhook event payloads
- Sanitize image key in download path and guard JSON.parse
- Sanitize typing marker paths and wrap log writes in try/catch
- Ensure DATA_DIR exists before token write
- Persist internal token to file for cross-process-tree access
- Reject-reply fallback checks result instead of relying on .catch()
- readSheetData delegates to values API with proper URL encoding
- Chat pagination and URL encoding fixes

### Security
- Standards audit: 19 fixes covering input validation, ID normalization, lazy-load guards

## [0.1.5] - 2026-02-17

### Added
- Thread context isolation: thread messages stored separately from group context (#37)
- Lazy load fallback: fetch message history from API on first access after restart (#37)
- Bot reply recording via `/internal/record-outgoing` endpoint with auth (#37)
- Typing indicator with emoji reaction and auto-timeout (#37)
- In-memory chat history with configurable limits per group (#37)
- XML message format with structured tags (thread-context, group-context, current-message, replying-to) (#37)
- Group policy system with per-group config (groupPolicy, allowed_from, history_limit) (#37)
- Structured endpoint routing with metadata (type, root, parent, msg, thread) (#37)
- Reply quoting: fetch quoted message content for context (#37)
- Multiple image support with lazy download (#37)
- User name cache with TTL (in-memory primary, file for cold start) (#37)
- Permission error detection with owner notification (#37)
- Markdown-aware message chunking (preserves code blocks) (#37)

### Security
- parseEndpoint key whitelist to prevent prototype pollution (#37)

### Changed
- Message dedup map now cleaned periodically via timer (#37)
- Typing indicator retry with deferred cleanup on failure (#37)
- Admin CLI: new group management commands (list-groups, add-group, set-group-policy, etc.) (#37)

## [0.1.4] - 2026-02-15

### Added
- Webhook message_id dedup with 5-min TTL to prevent duplicate processing (#33)
- Immediate HTTP 200 response before async message processing — prevents Lark timeout retries (#33)

### Changed
- Verification token is now REQUIRED — service refuses to start without it (#33)
- Post-install prompts for verification token directly (no longer optional y/N gate) (#33)
- Post-upgrade no longer deletes verification_token during migration (#33)

## [0.1.3] - 2026-02-14

### Changed
- Switch API domain from Feishu (open.feishu.cn) to Lark international (open.larksuite.com) (#29)

## [0.1.2] - 2026-02-13

### Fixed
- Add strip_prefix to webhook Caddy route (#25)
- Remove LARK_WEBHOOK_URL from required config — webhook URL now derived from domain (#26)
- Default group whitelist to deny-all except owner for security (#27)

### Added
- Group whitelist toggle: `enable-group-whitelist` / `disable-group-whitelist` admin commands (#27)

## [0.1.1] - 2026-02-12

### Added
- `http_routes` declaration in SKILL.md for automatic Caddy reverse proxy configuration (#22)
- Verification Token support for webhook request validation (#24)
- Cloudflare SSL compatibility documentation

### Fixed
- Improve post (rich text) message extraction (#23)

## [0.1.0] - 2026-02-11

Initial public release.

### Added
- Lark/Feishu webhook integration with event subscription
- Owner auto-binding (first private chat user becomes owner)
- Group support: allowed groups, smart groups, @mention detection
- Group context — include recent messages when responding to @mentions
- Mention resolution (@_user_N placeholders to real names)
- Media support: images, files with lazy download and on-demand retrieval
- C4 protocol integration with rejection response and retry
- Hooks-based lifecycle (post-install, post-upgrade, pre-upgrade)
- Admin CLI for managing groups, whitelist, and owner
- PM2 service management via ecosystem.config.cjs
