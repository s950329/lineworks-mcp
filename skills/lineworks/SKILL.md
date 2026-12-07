---
name: lineworks
description: Check a personal LINE WORKS connection when the user asks about account or real-time connection status.
---

Read the tools exposed by the installed server. Use `get_status` when the user asks about the account or its connection. Report the account and connection state returned by the local service. If the check fails, give the error to the user and keep the sign-in state unknown.

This preview provides a status check. If the user asks about sending a message and a future version actually exposes that tool, show the sending account, the destination chat and its identifier, and the exact text including line breaks. Wait for explicit approval of that draft and destination before sending.
