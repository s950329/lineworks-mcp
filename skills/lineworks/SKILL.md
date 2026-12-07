---
name: lineworks
description: Check a LINE WORKS connection and use the local lineworks-mcp daemon to read chats, find contacts and send user-approved messages.
---

Use `get_status` to identify the connected account and check whether the daemon is in read-only mode. If it fails, report the error and keep the sign-in state unknown. If the sign-in has expired, ask the user to run `lineworks-mcp login` on the computer running the daemon.

Use `list_chats` or `search_contacts` to resolve names. Confirm ambiguous matches with the user. Read messages, search history or wait for incoming messages according to the user's request. Keep recalled message content out of summaries and quotes.

Before sending a message, show the sending account, destination chat name and number, and the exact text including line breaks and signature. For a quoted reply, identify the original message too. Use `send_message` with `dry_run: true` for a preview. Wait for the user's explicit approval of that exact draft and destination before sending. Ask again if either changes. If delivery is uncertain, inspect the chat before retrying.

Watch deliveries go to a separately configured webhook. The [user guide](../../README.md) lists the available tools and watch settings.
