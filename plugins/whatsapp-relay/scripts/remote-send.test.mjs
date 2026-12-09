import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSendHandler } from "./remote-send.mjs";

test("same-key concurrent requests and daemon restarts never repeat an uncertain send", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "receipt-"));
  t.after(() => fs.rm(directory, {recursive:true,force:true}));
  let online = false;
  let attempts = 0;
  const owner = { async sendMessage() { attempts++; throw new Error("lost acknowledgement"); } };
  const options = {directory, reader:{canSendTo:async () => true}, connectedSocket:() => online ? owner : null};
  const handle = createSendHandler(options);
  const input = {chatId:"fixture@g.us", text:"synthetic content", requestId:randomUUID()};
  assert.equal((await handle({...input,text:"  "})).status, "invalid");
  assert.equal((await handle(input)).status, "offline");
  online = true;
  const results = await Promise.all([handle(input),handle(input),handle(input)]);
  assert.ok(results.every(result => result.status === "unconfirmed"));
  assert.equal((await createSendHandler(options)(input)).status, "unconfirmed");
  assert.equal(attempts, 1);
  const record = await fs.readFile(path.join(directory, input.requestId + ".json"), "utf8");
  assert.ok(!record.includes(input.chatId) && !record.includes(input.text));
});
