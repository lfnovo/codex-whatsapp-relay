import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  normalizeDirectJid,
  normalizePhoneNumber,
  parseBlocklist,
  WhatsAppBlocklist
} from "./blocklist.mjs";

test("parseBlocklist accepts formatted international numbers, comments, and direct JIDs", () => {
  const parsed = parseBlocklist(`
# Never cache these people
+55 (11) 99999-0000 # private
123456789@lid
invalid
`);

  assert.deepEqual([...parsed.phoneNumbers], ["5511999990000"]);
  assert.deepEqual([...parsed.explicitJids], ["123456789@lid"]);
  assert.deepEqual(parsed.invalidLines, [5]);
  assert.equal(normalizePhoneNumber("+1 305 555 0199"), "13055550199");
  assert.equal(
    normalizeDirectJid("123456789:22@s.whatsapp.net"),
    "123456789@s.whatsapp.net"
  );
});

test("WhatsAppBlocklist resolves opaque LIDs without exposing phone numbers to the store", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whatsapp-blocklist-"));
  const filePath = path.join(directory, "blocklist.txt");
  await fs.writeFile(filePath, "+55 11 99999-0000\n", { mode: 0o600 });

  const blocklist = new WhatsAppBlocklist(filePath);
  const socket = {
    signalRepository: {
      lidMapping: {
        async getPNForLID(lid) {
          return lid.startsWith("opaque")
            ? "5511999990000:0@s.whatsapp.net"
            : null;
        },
        async getPNsForLIDs(lids) {
          return lids
            .filter((lid) => lid.startsWith("opaque"))
            .map((lid) => ({
              lid,
              pn: "5511999990000:0@s.whatsapp.net"
            }));
        },
        async getLIDsForPNs() {
          return [
            {
              lid: "opaque:0@lid",
              pn: "5511999990000@s.whatsapp.net"
            }
          ];
        }
      }
    }
  };

  await blocklist.loadIfChanged({ force: true });
  await blocklist.resolveJids(["opaque:22@lid"], socket);

  assert.equal(blocklist.isBlockedJidSync("opaque:22@lid"), true);
  assert.equal(blocklist.isBlockedJidSync("5511999990000@s.whatsapp.net"), true);
  assert.equal(blocklist.isBlockedJidSync("120363000000000@g.us"), false);
  assert.equal(blocklist.summary().phoneNumberCount, 1);

  await fs.rm(directory, { recursive: true, force: true });
});

test("Brazilian mobile aliases match both ninth-digit forms without changing landlines or country codes", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whatsapp-blocklist-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "blocklist.txt");
  await fs.writeFile(filePath, "+55 (11) 99876-5432\n551187654321\n551132345678\n");
  const blocklist = new WhatsAppBlocklist(filePath);
  await blocklist.loadIfChanged();
  for (const number of ["5511998765432", "551198765432", "5511987654321", "551187654321"]) {
    assert.equal(blocklist.isBlockedJidSync(`${number}:22@s.whatsapp.net`), true);
  }
  assert.equal(blocklist.isBlockedJidSync("5511932345678@s.whatsapp.net"), false);
  assert.equal(blocklist.isBlockedJidSync("11998765432@s.whatsapp.net"), false);
});

test("missed LID lookups are retried and local legacy-number mappings work offline", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whatsapp-blocklist-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "blocklist.txt");
  await fs.writeFile(filePath, "5511998765432\n");
  const blocklist = new WhatsAppBlocklist(filePath, { retryDelayMs: 0 });
  let calls = 0;
  const socket = { signalRepository: { lidMapping: {
    getLIDsForPNs: async () => ++calls === 1 ? [] : [{lid: "123456789@lid", pn: "551198765432@s.whatsapp.net"}]
  }}};
  await blocklist.resolveJids([], socket);
  assert.equal(blocklist.resolvedPhoneNumbers.size, 0);
  await blocklist.resolveJids([], socket);
  assert.equal(blocklist.isBlockedJidSync("123456789@lid"), true);
  await fs.writeFile(path.join(directory, "lid-mapping-551198765432.json"), JSON.stringify("987654321"));
  const offline = new WhatsAppBlocklist(filePath);
  await offline.resolveLocalMappings(directory);
  assert.equal(offline.isBlockedJidSync("987654321:22@lid"), true);
  assert.equal(offline.isBlockedJidSync("987654321@hosted.lid"), true);
});

test("a mapped blocked number also excludes the hosted form of its LID", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "relay-hosted-"));
  t.after(() => fs.rm(directory, {recursive: true, force: true}));
  const filePath = path.join(directory, "blocklist.txt");
  await fs.writeFile(filePath, "13055550199");
  const blocklist = new WhatsAppBlocklist(filePath);
  const socket = {signalRepository: {lidMapping: {
    getLIDsForPNs: async () => [{lid: "fixture@lid", pn: "13055550199@s.whatsapp.net"}]
  }}};
  await blocklist.resolveJids([], socket);
  assert.equal(blocklist.isBlockedJidSync("fixture:2@hosted.lid"), true);
  assert.equal(blocklist.needsResolution("unlisted@lid"), false);
});
