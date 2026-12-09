import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WhatsAppBlocklist } from "./blocklist.mjs";
import { WhatsAppRuntime } from "./runtime.mjs";
import { WhatsAppStore } from "./store.mjs";

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whatsapp-runtime-blocklist-"));
  t.after(() => fs.rm(directory, {recursive: true, force: true}));
  const filePath = path.join(directory, "blocklist.txt");
  await fs.writeFile(filePath, "5511998765432\n");
  const runtime = new WhatsAppRuntime({
    blocklist: new WhatsAppBlocklist(filePath, {retryDelayMs: 0}), mappingDirectory: directory
  });
  runtime.store = new WhatsAppStore(path.join(directory, "store.json"));
  return {runtime, directory};
}

function addMessage(store, chatId, id, participant, participantAlt) {
  store.ingestMessage({key: {remoteJid: chatId, id, participant, participantAlt},
    messageTimestamp: 1, message: {conversation: id}});
}

test("refresh purges known numbers on network failure and retries unchanged blocklist", async (t) => {
  const {runtime} = await fixture(t);
  addMessage(runtime.store, "551198765432@s.whatsapp.net", "blocked-direct");
  addMessage(runtime.store, "123456789@lid", "blocked-lid");
  addMessage(runtime.store, "allowed@s.whatsapp.net", "allowed");
  await runtime.store.flushSave();
  let failing = true;
  runtime.socket = {signalRepository: {lidMapping: {
    getPNsForLIDs: async () => [],
    getLIDsForPNs: async () => {
      if (failing) throw new Error("Connection Closed");
      return [{lid: "123456789@lid", pn: "551198765432@s.whatsapp.net"}];
    }
  }}};
  await assert.rejects(runtime.refreshBlocklist(), /Connection Closed/);
  assert.equal(runtime.store.getMessageCount("551198765432@s.whatsapp.net"), 0);
  failing = false;
  const result = await runtime.refreshBlocklist();
  assert.equal(result.changed, false);
  assert.equal(runtime.store.getMessageCount("123456789@lid"), 0);
  assert.equal(runtime.store.getMessageCount("allowed@s.whatsapp.net"), 1);
  const disk = JSON.parse(await fs.readFile(runtime.store.filePath, "utf8"));
  assert.equal(disk.messages["123456789@lid"], undefined);
});

test("cached reads filter direct chats, group authors and previews offline without writing shared cache", async (t) => {
  const {runtime, directory} = await fixture(t);
  await fs.writeFile(path.join(directory, "lid-mapping-551198765432.json"), JSON.stringify("123456789"));
  addMessage(runtime.store, "123456789@lid", "blocked-direct");
  addMessage(runtime.store, "group@g.us", "allowed", "allowed@lid");
  addMessage(runtime.store, "group@g.us", "blocked-group", "unmapped@lid", "551198765432@s.whatsapp.net");
  await runtime.store.flushSave();
  const before = await fs.readFile(runtime.store.filePath, "utf8");
  const result = await runtime.prepareCachedRead();
  assert.equal(result.messages, 2);
  assert.equal(runtime.store.resolveChat({chatId: "123456789@lid"}).match, null);
  assert.deepEqual(runtime.store.getMessages("group@g.us").map(m => m.id), ["allowed"]);
  assert.equal(runtime.store.data.chats["group@g.us"].lastMessageText, "allowed");
  assert.equal(runtime.store.pendingSave, null);
  assert.equal(await fs.readFile(runtime.store.filePath, "utf8"), before);
});
