import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { createSendHandler, listenForSends, submitToDaemon } from "./remote-send.mjs";
import { once } from "node:events";
import { createLocalJWKSet, generateKeyPair, exportJWK, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRemoteApp, readConfig } from "./remote-server.mjs";
import { createReader } from "./remote-reader.mjs";

test("remote HTTP discovery, owner authorization and cache-only tools", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "remote-relay-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const paths = { authDir: dir, storeFile: path.join(dir, "store.json"),
    blocklistFile: path.join(dir, "blocklist.txt"), syncStateFile: path.join(dir, "sync-state.json") };
  const blocked = "13055550199@s.whatsapp.net";
  const group = "test@g.us";
  const cache = JSON.stringify({
    chats: { [group]: {id: group, name: "Fixture"}, [blocked]: {id: blocked, name: "private"} },
    messages: { [group]: [{participant: "13055550101@s.whatsapp.net", timestamp: 10, text: "visible"},
      {participant: "123@lid", timestamp: 15, text: "private"}, {participant: "999@lid", timestamp: 16, text: "unresolved"}] }
  });
  await fs.writeFile(paths.storeFile, cache, {mode: 0o400});
  await fs.writeFile(paths.blocklistFile, "13055550199\n13055550198", {mode: 0o400});
  await fs.writeFile(path.join(dir, "lid-mapping-13055550199.json"), '"123"');
  const env = { RELAY_RESOURCE_URL: "https://relay.example/mcp",
    RELAY_OAUTH_ISSUER: "https://login.example/", RELAY_OAUTH_JWKS_URL: "https://login.example/keys",
    RELAY_OAUTH_SUBJECT: "owner" };
  const windows = process.platform === "win32";
  const config = readConfig(env);
  if (windows) {
    assert.throws(() => readConfig({ ...env, RELAY_ENABLE_SEND: "true" }), /RELAY_SEND_IPC_KEY/);
    const writerConfig = readConfig({ ...env, RELAY_ENABLE_SEND: "true",
      RELAY_SEND_IPC_KEY: randomBytes(32).toString("hex") });
    config.sendEndpoint = writerConfig.sendEndpoint;
  } else {
    config.sendEndpoint = { socketPath: path.join(dir, "s") };
  }
  const keys = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({ keys: [await exportJWK(keys.publicKey)] });
  const reader = createReader(paths);
  const sent = [];
  const socket = { async sendMessage(id, content) {
    sent.push([id, content.text]);
    return {key:{id:"synthetic"}};
  }};
  const handler = createSendHandler({reader, connectedSocket: () => socket, directory: path.join(dir, "receipts")});
  const ipc = await listenForSends(handler, config.sendEndpoint);
  t.after(() => new Promise(resolve => ipc.close(resolve)));
  const app = createRemoteApp(config, reader, jwks);
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); }));
  const base = "http://127.0.0.1:" + listener.address().port;
  const url = new URL("/mcp", base);
  const sign = (fields = {}) => new SignJWT({
    sub: "owner", scope: "whatsapp.read", iss: config.issuer, aud: config.resource.href,
    exp: Math.floor(Date.now()/1000) + 120, ...fields
  }).setProtectedHeader({alg: "RS256"}).sign(keys.privateKey);

  const metadata = await fetch(base + "/.well-known/oauth-protected-resource/mcp");
  assert.equal((await metadata.json()).resource, config.resource.href);
  const anonymous = await fetch(url, { method: "POST" });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("www-authenticate"), /resource_metadata=/);
  for (const [fields, status] of [[{sub:"other"},401], [{aud:"other"},401],
    [{iss:"https://other.example/"},401], [{exp:1},401], [{scope:"other"},403]]) {
    const res = await fetch(url, {method:"POST", headers:{Authorization:"Bearer " + await sign(fields)}});
    assert.equal(res.status, status);
  }
  const headers = { Authorization: "Bearer " + await sign() };
  assert.equal((await fetch(url, {method:"POST", headers:{...headers,Origin:"https://other.example"}})).status, 403);
  const client = new Client({name:"fixture",version:"1"});
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: {headers} }));
  t.after(() => client.close());
  const list = await client.listTools();
  assert.deepEqual(list.tools.map(x => x.name).sort(), ["whatsapp_list_chats","whatsapp_read_messages","whatsapp_sync_status"]);
  assert.ok(list.tools.every(x => x.annotations.readOnlyHint));
  const call = (name, args = {}) => client.callTool({name, arguments:args});
  for (const name of ["whatsapp_send_message", "whatsapp_start_auth", "whatsapp_start_sync"]) {
    assert.ok((await call(name)).isError);
  }
  assert.match((await call("whatsapp_sync_status")).content[0].text, /sync_health: stopped/);
  const chats = JSON.parse((await call("whatsapp_list_chats")).content[0].text);
  assert.deepEqual(chats.map(c => c.chatId), [group]);
  const read = () => call("whatsapp_read_messages", {chatId:group});
  assert.deepEqual(JSON.parse((await read()).content[0].text).map(m => m.text), ["visible"]);
  assert.equal(await fs.readFile(paths.storeFile, "utf8"), cache);
  for (const file of [paths.storeFile, paths.blocklistFile]) {
    const mode = (await fs.stat(file)).mode;
    assert.equal(mode & (windows ? 0o222 : 0o777), windows ? 0 : 0o400);
  }
  // Same endpoint and subject, independently authorized client.
  const writer = new Client({name:"fixture-writer",version:"1"});
  await writer.connect(new StreamableHTTPClientTransport(url, {requestInit:{headers:{
    Authorization: "Bearer " + await sign({scope: "whatsapp.read whatsapp.send"})
  }}}));
  t.after(() => writer.close());
  const send = (client, args) => client.callTool({name:"whatsapp_send_message", arguments:args});
  const args = {chatId:group, text:"Fixture only.", requestId:randomUUID()};
  if (windows) {
    const wrongKey = { ...config.sendEndpoint, psk: randomBytes(32) };
    assert.deepEqual(await submitToDaemon(args, wrongKey), { status: "unconfirmed" });
    assert.equal(sent.length, 0);
  }
  assert.ok((await send(writer,args)).isError); // Host opt-in is off.
  config.sendEnabled = true;
  assert.ok((await send(client,args)).isError); // Read token alone is insufficient.
  assert.equal((await client.listTools()).tools.length, 3);
  const sendTool = (await writer.listTools()).tools.find(tool => tool.name === "whatsapp_send_message");
  assert.equal(sendTool.annotations.readOnlyHint, false);
  assert.equal(sendTool.annotations.openWorldHint, true);
  const invoke = async fields => JSON.parse((await send(writer,fields)).content[0].text).status;
  assert.equal(await invoke({...args,chatId:blocked}), "recipient_unavailable");
  assert.equal(await invoke({...args,chatId:"unknown@g.us"}), "recipient_unavailable");
  assert.equal(sent.length, 0);
  const attempts = await Promise.all([invoke(args), invoke(args)]);
  assert.ok(attempts.includes("submitted"));
  assert.ok(attempts.every(status => ["submitted", "unconfirmed"].includes(status)));
  assert.equal(await invoke(args), "submitted");
  assert.equal(await invoke({...args,text:"different"}), "id_conflict");
  assert.deepEqual(sent, [[group,args.text]]);

  // Windows cannot replace a destination with the read-only attribute set.
  if (windows) await fs.chmod(paths.blocklistFile, 0o600);
  await fs.writeFile(paths.blocklistFile + ".new", "13055550101\n13055550199\n13055550198");
  await fs.rename(paths.blocklistFile + ".new", paths.blocklistFile);
  assert.deepEqual(JSON.parse((await read()).content[0].text), []);
  await fs.unlink(paths.blocklistFile);
  assert.ok((await read()).isError);
  assert.equal(await invoke({...args,requestId:randomUUID()}), "policy_unavailable");
  assert.equal(sent.length, 1);
  assert.equal(await fs.access(paths.syncStateFile).then(() => true, () => false), false);
});
