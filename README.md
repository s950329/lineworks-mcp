# lineworks-mcp

[English](README.md) · [繁體中文](docs/README.zh-TW.md) · [日本語](docs/README.ja.md) · [한국어](docs/README.ko.md)

lineworks-mcp is an unofficial project for working in your existing LINE WORKS chats with your own account. You sign in once in a browser window. A local daemon then keeps the connection, stores messages on your computer and serves the chat tools to your AI assistant. An optional watcher forwards new messages from selected chats to a webhook.

It is not made by or affiliated with LINE WORKS. It uses the same web endpoints as the LINE WORKS web client rather than a published API, so it can stop working when the service changes. Read the disclaimer below before connecting an account.

Also listed on [Glama](https://glama.ai/mcp/servers/s950329/lineworks-mcp).

## Disclaimer

- LINE WORKS has not approved this project. Article 10 of the [LINE WORKS platform terms](https://line-works.com/terms/platform/) (in Japanese) restricts creating or distributing related services without permission, and collecting or extracting data from the platform. Using this project may be judged a breach of those terms.
- Under Article 20, a breach can lead to suspension or termination, including the loss of stored data. This can affect your organization's whole contract, not only your account.
- If your organization provides your account, get its administrator's permission first. Messages are stored on your computer, and anything the assistant reads is sent to the AI service you use.
- The software is provided as is, without warranty, under the [MIT license](LICENSE). You are responsible for how you use it.

## Quick start

Install Node.js 24 and Google Chrome, then run one command. Replace `claude-code` with your assistant.

```sh
npx lineworks-mcp init claude-code
```

The command installs the package to `~/.local/share/lineworks-mcp`, registers it with the assistant, opens a browser window for you to sign in to LINE WORKS, starts the daemon at login and checks the connection. Signing in is the only step you do yourself. Reopen the assistant when it finishes.

If a step fails, the command says which one. Run the same command again and it continues, keeping the finished steps. Add `--read-only` to block sending, reacting and marking as read. The watcher is set up separately, as described below.

The rest of this page describes each step, for setting up by hand or from source.

## Set up an assistant

Install Node.js 24 and run these commands from the source directory. The example uses Claude Code. The first setup command previews the change. The second registers the server for your user account. Reopen the assistant after registration.

```sh
npm ci
node bin/lineworks-mcp.mjs setup claude-code --dry-run
node bin/lineworks-mcp.mjs setup claude-code
```

To install from npm instead, run `npm install -g lineworks-mcp`. Then use `lineworks-mcp` in place of `node bin/lineworks-mcp.mjs` in every command on this page.

Available targets are `claude-code`, `claude-desktop`, `codex`, `gemini`, `cursor`, `vscode`, `windsurf`, and `opencode`. Install the target assistant first. Claude Desktop setup is available on macOS. On Linux, use `claude-code`.

Setup registers the server as `lineworks-mcp`. If you move the source or Node executable and setup reports a collision, inspect the existing `lineworks-mcp` entry, remove it from your assistant, and run setup again. For Claude Code, use `claude mcp remove --scope user lineworks-mcp`.

lineworks-mcp supports macOS and Linux. Windows is not supported yet.

## Sign in and start the daemon

Sign in from the source directory. A browser window opens. Sign in there, including any two-step verification. When sign-in completes, the browser closes and the sign-in is saved to Keychain on macOS or the Secret Service on Linux. No browser profile is kept on disk. Google Chrome is used when installed. Otherwise run `npx playwright install chromium` first.

```sh
node bin/lineworks-mcp.mjs login
node bin/lineworks-mcp.mjs daemon install
```

The daemon starts at login and restarts if it stops. It uses launchd on macOS and the systemd user manager on Linux. To try it in the foreground instead, run `node bin/lineworks-mcp.mjs daemon`. Remove the service with `daemon uninstall`.

Two install options change what the daemon does. Reinstalling without them keeps the current setting.

- `--read-only` blocks sending, reactions and marking chats read. `--allow-send` lifts it.
- `--keep-alive` syncs every 5 minutes, which also keeps the sign-in from expiring after 24 hours without activity. `--no-keep-alive` turns it off. It is off by default, so the daemon calls LINE WORKS only for real-time events and your requests.

When the sign-in expires, run `login` again. The daemon picks up the new sign-in within 5 minutes without a restart. To be alerted, set `alert_webhook_url` in the configuration file. Without it, alerts go to `watch.webhook_url`. Alerts are sent at most once every 6 hours.

During sign-in the command records which real-time server your account uses. If it cannot detect one, set `push_host` in the configuration file to the host name the web client connects to for `/wmqtt`, such as `example.worksmobile.com`, and sign in again.

## Check the connection

Run `node bin/lineworks-mcp.mjs doctor`, or ask your assistant to call `get_status`. Both read the same local daemon status. The doctor also checks user services, the presence of a system credential and the most recent watcher delivery. With the daemon running, the report shows the signed-in account, real-time connection, and keep-alive setting. Without one, the command reports that the connection is unavailable and exits with an error. Running the check does not sign in or extend your session.

Use `LW_STATE_DIR` and `LW_API_PORT` when checking a custom installation. Pass the same values to your assistant's server environment. The default port is `18765`, and the default state folder is `~/.local/state/lineworks-mcp`.

On macOS the credential check uses Keychain. On Linux it uses the Secret Service in your desktop session. The Linux storage tools are `secret-tool` (provided by `libsecret-tools` on Debian and Ubuntu) and a provider such as `gnome-keyring`. The metadata check uses `gdbus`. Set `LW_KEYCHAIN_SERVICE` to store the sign-in under a different service name. Use the same value for `login`, `daemon install` and `doctor`.

When you call an MCP tool, its result is available to the AI service selected in your assistant. Review your organization’s policy before sharing account or chat data. See the [agent instructions](skills/lineworks/SKILL.md) and the [MIT license](LICENSE).

## Chat tools

The following tools appear in the assistant under `lineworks-mcp`. For example, use `list_chats` to find a channel number, then use `get_messages` with that number.

| Tool | What it does |
| --- | --- |
| `get_status` | Check account, read-only mode, keep-alive, real-time connection and cache status. |
| `list_chats` | List chats with the latest message and unread count. Filter by name or unread status. |
| `get_chat_info` | Read a chat's details and members. |
| `get_messages` | Read a page in chronological order. Pass `before_message_no` for earlier messages. |
| `get_unread_messages` | Read incoming unread messages grouped by chat. |
| `search_messages` | Search by keyword across chats or within one chat. |
| `search_contacts` | Find contacts by name, department or email. |
| `send_message` | Preview with `dry_run: true`, or send approved text to a chat, optionally quoting a message. |
| `react_message` | Add or remove a reaction on a message. |
| `mark_as_read` | Mark a chat read up to a selected message or the latest message. |
| `sync_now` | Request incremental synchronization or a full chat listing. |
| `wait_for_new_messages` | Wait up to 300 seconds for incoming messages. |
| `download_media` | Save a message attachment locally and return its path. |

## Watch selected chats

The watcher reads the daemon's local message store in read-only mode. It starts after existing history and sends new messages from the chats you select to your webhook. A batch contains the chat name, sender names, message text, attachment names and your replies for context. Choose a destination authorized to receive those messages.

Create `~/.config/lineworks-mcp/config.json` with a webhook you control and chat numbers from `list_chats`. The following values are examples.

```json
{
  "watch": {
    "chats": [101],
    "webhook_url": "https://example.invalid/events",
    "short_reply_patterns": ["ok(?:ay)?"]
  }
}
```

The webhook URL may carry a key, so make the file readable only by you: `chmod 600 ~/.config/lineworks-mcp/config.json`.

To watch every chat, set `"chats": "all"`. List chats to leave out in `"exclude_chats": [102, 103]`, which also works with a list of chats. The daemon follows about 20 recently active chats in real time and picks up the others at its next sync, so install it with `--keep-alive` when you watch every chat.

Run these commands from the package directory.

```sh
node bin/lineworks-mcp.mjs watch run --dry-run
node bin/lineworks-mcp.mjs watch run --once
node bin/lineworks-mcp.mjs watch install
node bin/lineworks-mcp.mjs watch uninstall
```

A dry run prints pending batches without saving or posting. To establish the starting point, run once against a store that already records the account. Each subsequent poll looks for newly stored messages. For foreground monitoring, use `watch run`. The installer registers the watcher with launchd on macOS or the systemd user manager on Linux. Reinstall after moving Node or the package. On macOS read `~/Library/Logs/lineworks-mcp-watch.log`. On Linux use `journalctl --user -u io.github.s950329.lineworks-mcp.watch.service`.

By default the watcher polls every 20 seconds. A chat's batch closes after 90 seconds of silence or 300 seconds total. Messages older than 10 minutes are skipped. Failed deliveries are retried for 30 minutes with the same batch ID and preserve order within each chat. A receiver can use `batch_id` to recognize retries. Messages recorded as recalled before a delivery attempt are removed from that batch. Set `poll_seconds`, `quiet_seconds`, `max_wait_seconds`, `max_age_minutes` and `give_up_minutes` under `watch` to change these limits.

The default database is `lineworks.db` under the state directory. The watcher keeps its queue in `watch/state.json` and writes delivery outcomes to `watch/deliveries.jsonl` within that directory. Set `LW_CONFIG` for a custom configuration file or `LW_DB_PATH` for an existing database. Install the service with the same environment overrides as the daemon.

## Try the message filter

From the project root, run `node --test` with Node.js 24. The tests use sample messages and run offline.

Import `filterMessageBatch(batch, watch)` from [the filter module](src/filter-message-batch.mjs). Pass one chat’s batch with a `messages` array. Each message has `from_me` (boolean), `text` (string), and `media_type` (an empty string for text or a media type such as `file`).

Short replies are kept by default. To skip replies like “OK” or “okay”, pass the following watch settings.

```json
{ "short_reply_patterns": ["ok(?:ay)?"] }
```

Patterns match the entire incoming text after trimming surrounding whitespace, ignoring case. “OK, which day?” is kept. An attachment is kept even with a blank or matching caption. Blank incoming text without an attachment is skipped.

If any incoming message remains, the function returns the batch with the retained messages in their original order, including your replies for context. Otherwise it returns `null`.
