import fs from "node:fs/promises";
import path from "node:path";
import { WhatsAppBlocklist, normalizeDirectJid, phoneNumberVariants } from "./blocklist.mjs";
import { WhatsAppStore } from "./store.mjs";
import { authDir, blocklistFile, storeFile, syncStateFile } from "./paths.mjs";
import { syncFreshnessLines } from "./sync-freshness.mjs";

async function reverseNumber(directory, jid) {
  const match = /^(\d+)@(?:hosted\.)?lid$/.exec(normalizeDirectJid(jid) ?? "");
  if (!match) return null;
  try {
    const value = JSON.parse(await fs.readFile(path.join(directory, `lid-mapping-${match[1]}_reverse.json`), "utf8"));
    return typeof value === "string" && /^\d+$/.test(value) ? value : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Each call gets its own snapshot. Filtering never changes the daemon's cache.
async function filteredSnapshot(paths) {
  const store = new WhatsAppStore(paths.storeFile);
  const policy = new WhatsAppBlocklist(paths.blocklistFile, { readOnly: true });
  await Promise.all([store.load({ readOnly: true }), policy.loadIfChanged()]);
  if (policy.invalidLines.length) throw new Error("Invalid blocklist");
  let unknownBlockedNumber = false;
  for (const jid of policy.explicitJids) {
    if (!jid.endsWith("@lid") && !jid.endsWith("@hosted.lid")) continue;
    const user = jid.split("@")[0];
    policy.resolvedJids.add(`${user}@lid`);
    policy.resolvedJids.add(`${user}@hosted.lid`);
    const number = await reverseNumber(paths.authDir, jid);
    if (!number) unknownBlockedNumber = true;
    else for (const alias of phoneNumberVariants(number)) policy.phoneAliases.add(alias);
  }
  await policy.resolveLocalMappings(paths.authDir, { reload: false });
  const unresolved = store.listStoredJids().filter(jid => policy.needsResolution(jid));
  const knownNumbers = new Map();
  for (let i = 0; i < unresolved.length; i += 32) {
    await Promise.all(unresolved.slice(i, i + 32).map(async jid => {
      knownNumbers.set(normalizeDirectJid(jid), await reverseNumber(paths.authDir, jid));
    }));
  }
  store.purgeBlocked(jid => {
    if (policy.isBlockedJidSync(jid)) return true;
    if (unknownBlockedNumber && /@(hosted|s\.whatsapp\.net)$/.test(jid)) return true;
    if (!policy.needsResolution(jid)) return false;
    const number = knownNumbers.get(normalizeDirectJid(jid));
    return !number || policy.phoneAliases.has(number);
  }, { persist: false });
  if (policy.phoneAliases.size || policy.explicitJids.size) {
    for (const [id, messages] of Object.entries(store.data.messages)) {
      if (id.endsWith("@g.us")) {
        store.data.messages[id] = messages.filter(m => m.fromMe || m.participant || m.participantAlt);
      }
    }
  }
  return store;
}

export function createReader(paths = { authDir, blocklistFile, storeFile, syncStateFile }) {
  return {
    async chats(options) {
      const store = await filteredSnapshot(paths);
      return store.listChats(options).map(chat => ({
        chatId: chat.id, name: chat.displayName, isGroup: chat.isGroup,
        lastMessageTimestamp: chat.lastMessageTimestamp ?? chat.timestamp ?? null
      }));
    },
    async canSendTo(chatId) {
      if (!/@(?:s\.whatsapp\.net|hosted|lid|hosted\.lid|g\.us)$/.test(chatId)) return false;
      const store = await filteredSnapshot(paths);
      return Object.hasOwn(store.data.chats, chatId) && store.data.chats[chatId].id === chatId;
    },
    async messages({ chatId, limit }) {
      const store = await filteredSnapshot(paths);
      if (!Object.hasOwn(store.data.chats, chatId) || !Object.hasOwn(store.data.messages, chatId)) return [];
      return store.getMessages(chatId, limit).map(message => ({
        timestamp: message.timestamp, fromMe: message.fromMe, sender: message.pushName ?? null,
        type: message.messageType, text: message.text
      }));
    },
    async status() {
      let state;
      try {
        state = JSON.parse(await fs.readFile(paths.syncStateFile, "utf8")).process;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        state = { status: "stopped" };
      }
      let running = false;
      if (Number.isSafeInteger(state.pid) && state.pid > 0) {
        try { process.kill(state.pid, 0); running = true; }
        catch (error) { if (error.code !== "ESRCH") throw error; }
      }
      return [`running: ${running}`, `whatsapp_status: ${running ? state.whatsappStatus : "idle"}`,
        `heartbeat_at: ${state.heartbeatAt ?? "unknown"}`, `remote_send: ${running && state.remoteSendEnabled ? "enabled" : "disabled"}`,
        ...syncFreshnessLines({ running, process: state })].join("\n");
    }
  };
}
