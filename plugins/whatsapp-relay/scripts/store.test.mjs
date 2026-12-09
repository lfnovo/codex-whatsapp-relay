import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WhatsAppStore } from "./store.mjs";

test("WhatsAppStore reloads cache changes written by another process", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whatsapp-store-"));
  const filePath = path.join(directory, "store.json");
  const writer = new WhatsAppStore(filePath);
  const reader = new WhatsAppStore(filePath);

  writer.upsertChat({
    id: "first@s.whatsapp.net",
    name: "First"
  });
  await writer.flushSave();
  await reader.load();
  assert.equal(reader.listChats().length, 1);

  await new Promise((resolve) => setTimeout(resolve, 5));
  writer.upsertChat({
    id: "second@s.whatsapp.net",
    name: "Second"
  });
  await writer.flushSave();

  assert.equal(await reader.reloadIfChanged(), true);
  assert.equal(reader.listChats().length, 2);
  assert.equal(await reader.reloadIfChanged(), false);

  if (process.platform !== "win32") {
    const mode = (await fs.stat(filePath)).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  await fs.rm(directory, { recursive: true, force: true });
});

test("WhatsAppStore purges blocked direct chats and blocked participants in groups", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whatsapp-store-purge-"));
  const filePath = path.join(directory, "store.json");
  const store = new WhatsAppStore(filePath);

  store.upsertContact({ id: "blocked@lid", name: "Blocked" });
  store.upsertChat({ id: "blocked@lid", name: "Blocked" });
  store.ingestMessage({
    key: { id: "direct", remoteJid: "blocked@lid", fromMe: false },
    messageTimestamp: 1,
    message: { conversation: "private" }
  });
  store.upsertChat({ id: "group@g.us", name: "Group" });
  store.ingestMessage({
    key: {
      id: "group-blocked",
      remoteJid: "group@g.us",
      participant: "blocked@lid",
      fromMe: false
    },
    messageTimestamp: 4,
    message: { conversation: "blocked group message" }
  });
  store.ingestMessage({
    key: {
      id: "group-allowed",
      remoteJid: "group@g.us",
      participant: "allowed@lid",
      fromMe: false
    },
    messageTimestamp: 3,
    message: { conversation: "allowed group message" }
  });

  const result = store.purgeBlocked((jid) => jid === "blocked@lid");
  await store.flushSave();

  assert.deepEqual(result, {
    chats: 1,
    contacts: 1,
    messages: 2,
    changed: true
  });
  assert.equal(store.data.chats["blocked@lid"], undefined);
  assert.equal(store.data.contacts["blocked@lid"], undefined);
  assert.equal(store.data.messages["blocked@lid"], undefined);
  assert.equal(store.data.messages["group@g.us"].length, 1);
  assert.equal(store.data.messages["group@g.us"][0].id, "group-allowed");
  assert.equal(store.data.chats["group@g.us"].lastMessageText, "allowed group message");
  assert.equal(store.data.chats["group@g.us"].unreadCount, 1);

  await fs.rm(directory, { recursive: true, force: true });
});
