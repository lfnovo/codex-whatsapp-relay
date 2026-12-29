# Remote Relay on a Mac mini

The mini owns the WhatsApp session. Its sync-only daemon updates the local cache. A separate, stateless Streamable HTTP MCP server reads that cache on `127.0.0.1:8787/mcp`. Remote clients share one session through the same HTTPS URL. The existing stdio plugin remains available for local administration.

| Remote tool | Result |
| --- | --- |
| `whatsapp_list_chats` | Permitted chat IDs and names, ordered by recency. Optional substring, unread filter and limit. |
| `whatsapp_read_messages` | Up to 100 cached messages for an ID returned by the list, ordered oldest to newest within that selection. |
| `whatsapp_sync_status` | Daemon heartbeat, connectivity, backlog and disk freshness. |

The remote process has no WhatsApp socket. It applies the current blocklist on every content request, including group participants, using local identity mapping files. A missing or invalid blocklist makes content unavailable. An explicitly empty file means that you have chosen to allow all chats. Unknown identities that could match the blocklist are withheld. The remote process reads cache and policy files. When outbound access is enabled, it hands authorized text to the sync daemon through a private Unix socket.

## Prepare the mini while the old host keeps syncing

Use a persistent Node installation (Node 22 LTS or newer) and a macOS account dedicated to the service or your own login account. In that account:

```sh
umask 077
mkdir -p ~/.codex/plugins ~/.config/whatsapp-relay
git clone --branch v0.7.0 https://github.com/lfnovo/codex-whatsapp-relay.git ~/.codex/plugins/whatsapp-relay
cd ~/.codex/plugins/whatsapp-relay
npm ci
npm test
npm run mac-mini:prepare
plutil -lint ~/.config/whatsapp-relay/launchd/*.plist
```

Preparation generates launch agent definitions with this clone's path and the absolute Node executable. It does not load either service. Regenerate the definitions if you move the clone or change the Node installation.

### HTTPS and OAuth

1. Choose a stable hostname, e.g. `relay.example.com`. Configure a TLS reverse proxy or outbound HTTPS tunnel forwarding this hostname to `http://127.0.0.1:8787` on the mini. Forward both `/mcp` and `/.well-known/oauth-protected-resource/mcp` and preserve the Authorization header. Forward the public Host header or use the loopback hostname. Configure the tunnel to recover after a reboot.
2. Use an OAuth authorization server supporting authorization code with PKCE (S256) and discoverable authorization-server metadata. Register the public resource identifier as the **exact URL** `https://relay.example.com/mcp`, with the delegated scope `whatsapp.read`. Configure it to honor the MCP client's resource parameter and issue RS256 JWT access tokens containing that audience, the owner's stable subject, expiration and space-delimited scope. Find its issuer and JWKS URI in its discovery metadata.
3. Register each client using its actual redirect URI or the provider's supported client registration flow. For ChatGPT, copy the redirect URI shown during custom app setup. Keep OAuth client secrets at the client/provider. The Relay needs only public verification settings and the single authorized subject.
4. Create `~/.config/whatsapp-relay/mini.env` with mode 600. Replace all example values:

```dotenv
RELAY_RESOURCE_URL=https://relay.example.com/mcp
RELAY_OAUTH_ISSUER=https://login.example.com/
RELAY_OAUTH_JWKS_URL=https://login.example.com/.well-known/jwks.json
RELAY_OAUTH_SUBJECT=replace-with-your-identity-provider-subject
RELAY_PORT=8787
```

Preserve the issuer's exact trailing slash, if it has one. By default both services use `~/.config/whatsapp-relay/blocklist.txt`. If you already use another path, set `WHATSAPP_RELAY_BLOCKLIST_FILE` to the same **absolute** path for both. Keep this configuration outside the checkout.

Start **only the remote reader** to check routing and OAuth before migrating private data. From the mini's login session:

```sh
mkdir -p ~/Library/LaunchAgents
install -m 600 ~/.config/whatsapp-relay/launchd/com.whatsapp-relay.remote.plist ~/Library/LaunchAgents/
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.whatsapp-relay.remote.plist
curl -fsS https://relay.example.com/.well-known/oauth-protected-resource/mcp
curl -si -X POST https://relay.example.com/mcp
```

The first request should advertise your exact resource and issuer. The second should return HTTP 401 with a Bearer challenge pointing to that metadata. In an OAuth-capable MCP client, sign in and run `tools/list`. Expect exactly the three tools above. A fresh mini should return stopped status; cache reads require the migrated files. If discovery works but sign-in fails, check redirect URI, audience, subject and delegated scope. An OAuth provider that only issues opaque tokens requires a different verifier.

## Optional text sending

Both jobs read the same `mini.env`. To enable text sending on this host:

1. Add `RELAY_ENABLE_SEND=true` to that file. Keep the default (unset) for a read-only deployment.
2. Add the delegated scope `whatsapp.send` to the existing OAuth resource. Grant **both** `whatsapp.read` and `whatsapp.send` only to clients you want to use for sending. The resource URL and owner subject stay the same.
3. Start the jobs normally at cutover. If they already run under launchd, restart them after editing the configuration. Reauthorize the chosen client and refresh its tool list. For Codex, use `codex mcp login whatsapp-remote --scopes whatsapp.read,whatsapp.send`. Read-only clients continue to see just the original three tools.
4. Check that the write-enabled client lists `whatsapp_send_message` and that sync status includes `remote_send: enabled`. This verifies setup without sending a message.

To send, use the exact `chatId` from `whatsapp_list_chats`, the authorized text (1–4000 characters) and a fresh UUID `requestId`. Confirm the intended chat and wording before making the call. Direct chats and groups already visible in the filtered cache are supported; the selected group is the audience. Blocked direct recipients, unknown chats, broadcasts and channels are excluded. The daemon checks the current policy before dispatch and uses its existing authenticated connection.

`submitted` means the WhatsApp library returned a message ID. Delivery and read receipts are separate. For `offline`, the caller may retry when the owner reconnects. For `unconfirmed`, keep the same UUID and check the conversation before taking further action. Do not generate a new UUID to retry an uncertain send. The private `data/send-receipts/` directory stores request fingerprints and outcomes across restarts; preserve it across migrations. Reusing a UUID for different text or a different chat returns `id_conflict`. A draft never calls this tool.

### Optional sending on an existing Windows host

The Windows sync daemon and MCP server use a local named pipe authenticated with a shared TLS key. Generate 32 random bytes encoded as hex and set them as `RELAY_SEND_IPC_KEY` in the private environment file used by **both** processes. Keep the key in the same restricted profile directory as the blocklist. The key is required only when `RELAY_ENABLE_SEND=true`.

```powershell
$relaySendKey = node -p "require('node:crypto').randomBytes(32).toString('hex')"
```

Use the same OAuth grant and verification steps above. On Windows, start the sync task and then the MCP task via Task Scheduler at cutover. Check that the read-only client still lists three tools and the authorized write client lists `whatsapp_send_message`. To exercise the full path with a simulated WhatsApp connection, run `node --test plugins/whatsapp-relay/scripts/remote-server.test.mjs`.

## Transfer the existing session

Arrange a private SSH connection to the mini. Keep the destination auth directory empty for the first transfer. Complete the copy with the source sync-only daemon stopped and the mini's sync agent still unloaded. A second live owner on another host can replace the first. Close local tools that could open a WhatsApp socket, including the controller bridge.

On the **old host**, check sync status, confirm the expected owner, then use the local `whatsapp_stop_sync` tool. If a service manager supervises the daemon, unload that service instead so it stays stopped. Verify that `whatsapp_sync_status` reports stopped. Then run the following from the source clone, replacing the SSH alias and blocklist path if needed:

```sh
set -e
mini=mac-mini
destination=.codex/plugins/whatsapp-relay/plugins/whatsapp-relay/data
source_data=plugins/whatsapp-relay/data
ssh "$mini" "umask 077; mkdir -p '$destination' .config/whatsapp-relay"
rsync -a "$source_data/auth/" "$mini:$destination/auth/"
rsync -a "$source_data/store.json" "$mini:$destination/store.json"
if test -d "$source_data/send-receipts"; then
  rsync -a "$source_data/send-receipts/" "$mini:$destination/send-receipts/"
fi
if test -f "$source_data/contact-bindings.json"; then
  rsync -a "$source_data/contact-bindings.json" "$mini:$destination/"
fi
rsync -a "${WHATSAPP_RELAY_BLOCKLIST_FILE:-$HOME/.config/whatsapp-relay/blocklist.txt}" "$mini:.config/whatsapp-relay/blocklist.txt"
```

Transfer only these files. Leave process state, owner locks, logs, outbox and controller configuration on the source. The daemon on the mini will create its own process state. Verify that the destination has the blocklist, store and `auth/creds.json` before starting the daemon. For a private equality check, run `rsync -anci` over the same source and destination paths and check for differences without displaying file contents.

On the **mini**:

```sh
set -e
cd ~/.codex/plugins/whatsapp-relay
test -s plugins/whatsapp-relay/data/auth/creds.json
test -s plugins/whatsapp-relay/data/store.json
test -f ~/.config/whatsapp-relay/blocklist.txt
install -m 600 ~/.config/whatsapp-relay/launchd/com.whatsapp-relay.sync.plist ~/Library/LaunchAgents/
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.whatsapp-relay.sync.plist
```

These are per-user launch agents: they restart failed processes and load when the account logs in. Set the mini to stay awake on power and verify login after a reboot (including FileVault unlock if enabled). Logs under `~/Library/Logs/whatsapp-relay/` are private operational files.

## Cutover and rollback

- In the remote client, call `whatsapp_sync_status`. Confirm a fresh heartbeat, a server completion timestamp, zero queued batches, and a recent persisted message on an active account. Check a known allowed chat. Confirm a known blocked conversation is absent. Wait for a new incoming message and verify it is readable remotely.
- For Codex, register the URL under a distinct name and sign in: `codex mcp add whatsapp-remote --url https://relay.example.com/mcp` then `codex mcp login whatsapp-remote --scopes whatsapp.read`. After verification, disable the local WhatsApp plugin in that client to avoid duplicate tools.
- In ChatGPT, add the same URL as a custom MCP server with OAuth and grant the read scope. Test the same allowed chat in a cloud session. Check tool availability in the target Dot separately; it depends on the account and environment.
- If the transition fails, unload the mini's sync agent with `launchctl bootout "gui/$(id -u)/com.whatsapp-relay.sync"`. Move its installed plist out of `~/Library/LaunchAgents` to prevent a later login from restarting it. Keep both hosts stopped while returning the mini's **current** auth directory, cache and send receipts to the old host. Preserve the old files privately first and use a fresh destination for the auth directory so stale key files are not mixed in. Start only the old host, verify its heartbeat and message time, then switch clients back. The remote reader can be unloaded the same way with the `com.whatsapp-relay.remote` label.
