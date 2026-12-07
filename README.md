# lineworks-mcp

[English](README.md) · [繁體中文](docs/README.zh-TW.md) · [日本語](docs/README.ja.md) · [한국어](docs/README.ko.md)

lineworks-mcp is an unofficial project for working in your existing LINE WORKS chats with your own account. This preview includes AI assistant setup, the `get_status` MCP tool, and a local message filter. Live chat operations and the account connection service are still in development.

## Set up an assistant

Install Node.js 24 and run these commands from the source directory. The example uses Cursor. The first setup command previews the change. The second registers the server for your user account. Reopen the assistant after registration.

```sh
npm ci
node bin/lineworks-mcp.mjs setup cursor --dry-run
node bin/lineworks-mcp.mjs setup cursor
```

Available targets are `claude-code`, `claude-desktop`, `codex`, `gemini`, `cursor`, `vscode`, `windsurf`, and `opencode`. Install the target assistant first. Claude Desktop setup is available on macOS. On Linux, use `claude-code`.

The preview registers as `lineworks-mcp-preview`. If you move the source or Node executable and setup reports a collision, inspect the old preview entry, remove it from your assistant, and register it again. For Claude Code, use `claude mcp remove --scope user lineworks-mcp-preview` after checking the old entry.

This preview supports macOS and Linux. Windows is not supported yet. Before connecting a work account, review the service terms for your tenant. [LINE WORKS terms](https://line-works.com/en/app/terms/)

## Check the connection

Run `npm run doctor`, or ask your assistant to call `get_status`. Both read the same local daemon status. With a compatible daemon running, the report shows the signed-in account, real-time connection, and keep-alive setting. Without one, the command reports that the connection is unavailable and exits with an error. Running the check does not sign in or extend your session.

Use `LW_STATE_DIR` and `LW_API_PORT` when checking a custom installation. Pass the same values to your assistant's server environment. The default port is `18765`, and the default state folder is `~/.local/state/lineworks-mcp`.

When you call an MCP tool, its result is available to the AI service selected in your assistant. Review your organization’s policy before sharing account or chat data. See the [agent instructions](skills/lineworks/SKILL.md) and the [MIT license](LICENSE).

## Try the message filter

From the project root, run `node --test` with Node.js 24. The tests use sample messages and run offline.

Import `filterMessageBatch(batch, watch)` from [the filter module](src/filter-message-batch.mjs). Pass one chat’s batch with a `messages` array. Each message has `from_me` (boolean), `text` (string), and `media_type` (an empty string for text or a media type such as `file`).

Short replies are kept by default. To skip replies like “OK” or “okay”, pass the following watch settings.

```json
{ "short_reply_patterns": ["ok(?:ay)?"] }
```

Patterns match the entire incoming text after trimming surrounding whitespace, ignoring case. “OK, which day?” is kept. An attachment is kept even with a blank or matching caption. Blank incoming text without an attachment is skipped.

If any incoming message remains, the function returns the batch with the retained messages in their original order, including your replies for context. Otherwise it returns `null`.
