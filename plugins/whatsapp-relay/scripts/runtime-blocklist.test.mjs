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

function message(id, participant) {
  return { key: { id, remoteJid: "fixture@g.us", participant },
    messageTimestamp: 100, message: { conversation: "fixture" } };
}

test("a slow maintenance lookup leaves safe traffic flowing and retries only withheld items", async (t) => {
  const {runtime} = await fixture(t);
  let startLookup, finishLookup;
  const started = new Promise(resolve => { startLookup = resolve; });
  const held = new Promise(resolve => { finishLookup = resolve; });
  let failures = true;
  let attempts = 0;
  runtime.socket = {signalRepository: {lidMapping: {
    getPNsForLIDs: async () => [
      {lid: "known@lid", pn: "5511998765432@s.whatsapp.net"},
      {lid: "ok@lid", pn: "unlisted@s.whatsapp.net"}
    ],
    getLIDsForPNs: async () => {
      attempts++;
      if (failures) { startLookup(); await held; throw new Error("428"); }
      return [];
    }
  }}};
  const refresh = runtime.refreshBlocklist();
  await started;
  assert.equal(runtime.refreshBlocklist(), refresh);
  const emitted = [];
  runtime.on("messages.upsert", payload => emitted.push(...payload.messages.map(m => m.key.id)));
  const messages = [message("deferred", "ok@lid"), message("blocked", "known@lid"),
    message("ready", "unlisted@s.whatsapp.net")];
  await runtime.receiveBatch("messages.upsert", {type: "notify"}, {messages});
  assert.deepEqual(emitted, ["ready"]);
  assert.equal(runtime.summary().freshness.pendingBatches, 1);
  await runtime.store.flushSave();
  const saved = JSON.parse(await fs.readFile(runtime.store.filePath, "utf8"));
  assert.deepEqual(saved.messages["fixture@g.us"].map(m => m.id), ["ready"]);
  finishLookup();
  await assert.rejects(refresh, /428/);
  failures = false;
  await runtime.refreshBlocklist();
  await runtime.refreshBlocklist();
  assert.deepEqual(emitted, ["ready", "deferred"]);
  assert.equal(runtime.summary().freshness.pendingBatches, 0);
  assert.ok(attempts >= 2);
  await runtime.store.flushSave();
});

test("a timeout bounds maintenance and repeated polls share the underlying query", async (t) => {
  const {runtime} = await fixture(t);
  runtime.blocklist.lookupTimeoutMs = 12;
  let calls = 0;
  let complete;
  runtime.socket = {signalRepository: {lidMapping: {
    getLIDsForPNs: () => { calls++; return new Promise(resolve => { complete = resolve; }); }
  }}};
  await assert.rejects(runtime.refreshBlocklist(), /timed out/);
  await assert.rejects(runtime.refreshBlocklist(), /timed out/);
  assert.equal(calls, 1);
  complete([]);
});

test("history completion is delayed until all identities have been classified", async (t) => {
  const {runtime} = await fixture(t);
  const deliveries = [];
  runtime.on("messaging-history.set", p => deliveries.push([p.isLatest, p.messages.map(m => m.key.id)]));
  await runtime.receiveBatch("messaging-history.set", {isLatest: true}, {
    messages: [message("ready", "unlisted@s.whatsapp.net"), message("later", "ok@lid")],
    contacts: [], chats: []
  });
  assert.deepEqual(deliveries, [[false, ["ready"]]]);
  runtime.socket = {signalRepository:{lidMapping:{
    getPNsForLIDs: async () => [{lid: "ok@lid", pn: "unlisted@s.whatsapp.net"}],
    getLIDsForPNs: async () => []
  }}};
  await runtime.refreshBlocklist();
  assert.deepEqual(deliveries, [[false, ["ready"]], [true, ["later"]]]);
  await runtime.store.flushSave();
});
