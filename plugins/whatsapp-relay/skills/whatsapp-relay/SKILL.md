---
name: whatsapp-relay
description: Connect and manage a local WhatsApp account from Codex using a terminal QR code and WhatsApp MCP tools.
---

# WhatsApp Relay

Use this skill when the user wants to connect WhatsApp, inspect recent chats, read messages, sync older history on demand, send a message from Codex, or control Codex from an allowed WhatsApp number.

## Workflow

1. Check local auth state first:

   Use the `whatsapp_auth_status` plugin tool.

2. If WhatsApp is not authenticated, run the QR flow:

   Use the `whatsapp_start_auth` plugin tool.

3. The tool returns a terminal QR block. Tell the user to scan that QR directly from the terminal or Codex output.

4. After auth succeeds, prefer the plugin's WhatsApp MCP tools for chat listing, history sync, message review, and sending replies.

5. If the user wants the local cache to stay current without controlling Codex from WhatsApp, start sync-only mode:

   Use `whatsapp_start_sync`.

   - Check it with `whatsapp_sync_status`.
   - Stop it with `whatsapp_stop_sync`.
   - Sync-only mode never forwards inbound messages to Codex. Outbound text via the remote MCP requires the separate server opt-in and the whatsapp.send OAuth scope.
   - Cached reads remain available while it runs.
   - Stop sync-only mode before using the local stdio tool to send a message or requesting older history because only one process may own the live WhatsApp session.

6. Honor the local cache blocklist:

   - Default path: `~/.config/whatsapp-relay/blocklist.txt`.
   - Put one international phone number per line. Formatting characters are allowed; comments start with `#`.
   - Use `whatsapp_blocklist_status` to inspect only the path and counts. Never echo blocklist entries unless the user explicitly asks.
   - Blocked direct chats, contacts, and messages are excluded from the cache. Messages authored by blocked participants inside groups are excluded too.
   - The live runtime reloads changes within about 10 seconds and purges matching cached records.

7. For recurring contacts, use a stable semantic `personRef`:

   - On first use, pass both `personRef` and `chatName`, for example `personRef: "usuario-exemplo"` and `chatName: "Usuario Exemplo"`.
   - The plugin stores the resolved transport id in its private local binding cache.
   - On later calls, pass only `personRef`.
   - Use `whatsapp_bind_chat` to create or refresh a binding, `whatsapp_list_chat_bindings` to inspect bindings without exposing transport ids, and `whatsapp_forget_chat_binding` to remove one.

8. If the QR code expires, rerun `whatsapp_start_auth`.

9. If the user wants to control Codex from WhatsApp, stop sync-only mode and set up the controller bridge:

   Use `whatsapp_allow_controller`, then `whatsapp_start_controller_bridge`.

10. Once the bridge is running, allowed direct chats can:

   - send plain text to continue the current Codex session
   - send voice notes that are transcribed locally before continuing the current Codex session
   - receive outbound WhatsApp voice-note replies when voice reply mode is enabled for that chat
   - send `/new` or `/n` to start fresh
   - send `/sessions` or `/ls` to list recent Codex threads
   - send `/1`, `/2`, ... or `/session <number|thread-id-prefix>` or `/c <number|thread-id-prefix>` to switch this chat to another Codex session
   - send `/status` or `/st` to inspect the active session
   - send `/permissions` or `/p` to inspect the current permission level
   - send `/voice` to inspect or change outbound voice-reply mode for that chat
   - send `/permissions ro|ww|dfa` or `/permissions read-only|workspace-write|danger-full-access` to change the session sandbox level
   - send `/approve` or `/a`, `/approve session`, `/deny` or `/d`, or `/cancel` or `/q` to answer pending approvals in `workspace-write`
   - send `/stop` or `/x` to cancel the in-flight Codex run
   - send `/help` or `/h` to see command help

   The bridge uses `codex app-server` under the hood so each allowed number maps to a native Codex thread that can be resumed across messages.
   `workspace-write` is the safe default because guarded command and file-change approvals can be answered from WhatsApp.
   `danger-full-access` requires an explicit confirmation code from the chat before the bridge disables sandboxing for that session.
   Voice notes are transcribed locally with Parakeet v3 via `uvx` and `ffmpeg`, and short low-confidence transcripts are rejected so the chat can retry instead of sending a bad prompt to Codex.
   Outbound voice replies are synthesized locally through Chatterbox by default. English uses Turbo, and supported non-English replies route through Chatterbox Multilingual. macOS `say` remains available as an explicit fallback.
   While the bridge is running, treat it as the sole owner of the live WhatsApp session. Prefer cached reads from MCP tools and route outbound messages through the bridge instead of reconnecting a second socket.
   If the allowed controller is the same WhatsApp account linked to the plugin, the self chat can be used as the control surface and should be treated as a valid source of prompts.

## Local state

- Auth credentials: `plugins/whatsapp-relay/data/auth*`
- Chat cache: `plugins/whatsapp-relay/data/store.json`
- Private semantic bindings: `plugins/whatsapp-relay/data/contact-bindings.json`
- Sync-only process state and logs: `plugins/whatsapp-relay/data/sync-*`
- Cache blocklist: `~/.config/whatsapp-relay/blocklist.txt`

## Rules

- Do not guess a chat if multiple names match. List candidates first.
- If the user asks for older messages that are not in the local cache yet, use `whatsapp_sync_history` before concluding the history is unavailable.
- Keep outbound messages short and explicit when the user asks you to send one.
- If the user only wants a draft, do not call the send tool.
- Keep `npm run whatsapp:auth` as a local fallback, not the primary path.
- When relaying a QR from the plugin tools, preserve the compact block as-is instead of restyling or expanding it.
- Only allow explicit controller numbers to drive Codex from WhatsApp. Group chats should not be used as a control surface.
- Treat anything under `plugins/whatsapp-relay/data/auth*` as sensitive local state and keep it out of git.
- Treat `store.json` and `contact-bindings.json` as sensitive local state. Never copy raw chat ids, phone numbers, or message content into a tracked people file or project vault.
- Treat the blocklist as private configuration. Report counts and invalid line numbers without exposing its entries.
- Prefer sync-only mode for passive cache updates. Do not enable the controller bridge unless the user explicitly wants phone control.
- An outbound message is an external action. Only call `whatsapp_send_message` when the user has explicitly authorized the send; otherwise prepare a draft.
- Typed slash commands remain the most reliable admin surface for sessions, permissions, and approvals; voice notes are best for natural prompts plus short commands like `help`, `status`, `stop`, and `new session`.
