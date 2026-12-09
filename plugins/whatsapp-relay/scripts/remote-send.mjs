import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { dataDir } from "./paths.mjs";

const ipcDir = path.join(os.homedir(), ".config", "whatsapp-relay", "ipc");
const defaultSocket = path.join(ipcDir, "send.sock");
export const sendFields = {
  chatId: z.string().min(1).max(256).describe("Exact chatId returned by whatsapp_list_chats."),
  text: z.string().min(1).max(4000).refine(value => value.trim().length > 0, "Empty message"),
  requestId: z.string().uuid().describe("New UUID for this authorized send; reuse it for every retry of the same send.")
};
const schema = z.object(sendFields).strict();

async function existingReceipt(file, hash) {
  try {
    const receipt = JSON.parse(await fs.readFile(file, "utf8"));
    if (receipt.hash !== hash) return { status: "id_conflict" };
    return { status: receipt.status };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Publish a complete receipt before dispatch. If the process or the connection
// dies between dispatch and acknowledgement, the same key never sends again.
async function writeReceipt(file, receipt, first) {
  const temp = file + "." + randomUUID() + ".tmp";
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(receipt));
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (first) await fs.link(temp, file);
    else await fs.rename(temp, file);
    const directory = await fs.open(path.dirname(file), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } finally {
    await fs.rm(temp, {force:true});
  }
}

export function createSendHandler({ reader, connectedSocket, directory = path.join(dataDir, "send-receipts") }) {
  return async input => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { status: "invalid" };
    const {chatId, text, requestId} = parsed.data;
    const file = path.join(directory, requestId.toLowerCase() + ".json");
    const hash = createHash("sha256").update(JSON.stringify([chatId, text])).digest("hex");
    const receipt = await existingReceipt(file, hash);
    if (receipt) return receipt;
    try {
      if (!await reader.canSendTo(chatId)) return {status:"recipient_unavailable"};
    } catch {
      return {status:"policy_unavailable"};
    }
    if (!connectedSocket()) return {status:"offline"};
    await fs.mkdir(directory, {recursive:true, mode:0o700});
    try {
      await writeReceipt(file, {hash, status:"unconfirmed"}, true);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      return await existingReceipt(file, hash) ?? {status:"unconfirmed"};
    }
    // Use the current owner's open socket; never establish a new connection.
    const socket = connectedSocket();
    if (!socket) return {status:"unconfirmed"};
    try {
      const message = await socket.sendMessage(chatId, {text, linkPreview:null});
      if (!message?.key?.id) return {status:"unconfirmed"};
      await writeReceipt(file, {hash, status:"submitted"}, false);
      return {status:"submitted"};
    } catch {
      return {status:"unconfirmed"};
    }
  };
}

export async function listenForSends(handleSend, socketPath = defaultSocket) {
  // The daemon calls this only after acquiring exclusive ownership.
  await fs.mkdir(path.dirname(socketPath), {recursive:true, mode:0o700});
  const parent = await fs.lstat(path.dirname(socketPath));
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077)) {
    throw new Error("The send socket requires a private directory owned by the service user");
  }
  const stale = await fs.lstat(socketPath).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (stale && !stale.isSocket()) throw new Error("Send socket path already in use");
  if (stale) await fs.unlink(socketPath);
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/send") return res.writeHead(404).end();
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32768) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const result = await handleSend(input);
      res.writeHead(200, {"Content-Type":"application/json"}).end(JSON.stringify(result));
    } catch {
      res.writeHead(503).end();
    }
  });
  server.listen(socketPath);
  await once(server, "listening");
  await fs.chmod(socketPath, 0o600);
  return server;
}

export function submitToDaemon(input, socketPath = defaultSocket) {
  return new Promise(resolve => {
    const req = http.request({socketPath, path:"/send", method:"POST", agent:false,
      headers:{"Content-Type":"application/json"}, signal:AbortSignal.timeout(25_000)}, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("error", () => resolve({status:"unconfirmed"}));
      res.on("end", () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(body) : {status:"unconfirmed"});
        } catch { resolve({status:"unconfirmed"}); }
      });
    });
    req.on("error", error => resolve({status:
      ["ENOENT","ECONNREFUSED"].includes(error.code) ? "offline" : "unconfirmed"}));
    req.end(JSON.stringify(input));
  });
}
