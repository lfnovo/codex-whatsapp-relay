import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { dataDir } from "./paths.mjs";

const ipcDir = path.join(os.homedir(), ".config", "whatsapp-relay", "ipc");
const defaultSocket = path.join(ipcDir, "send.sock");
const pipeIdentity = "whatsapp-relay";
const pipeTls = { minVersion: "TLSv1.3", maxVersion: "TLSv1.3", ciphers: "TLS_AES_128_GCM_SHA256" };

export function readSendEndpoint(env = process.env) {
  if (process.platform !== "win32") return { socketPath: defaultSocket };
  const key = env.RELAY_SEND_IPC_KEY;
  if (!/^[0-9a-f]{64}$/i.test(key ?? "")) {
    throw new Error("Windows sending requires RELAY_SEND_IPC_KEY (32 random bytes encoded as hex)");
  }
  const psk = Buffer.from(key, "hex");
  const instance = createHash("sha256").update(psk).digest("hex").slice(0, 32);
  return { socketPath: "\\\\.\\pipe\\whatsapp-relay-send-" + instance, psk };
}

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
    // Windows cannot fsync a directory through Node. Flush the published file
    // before dispatch; the hard link still provides atomic first publication.
    const windows = process.platform === "win32";
    const published = await fs.open(windows ? file : path.dirname(file), windows ? "r+" : "r");
    try { await published.sync(); } finally { await published.close(); }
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

async function prepareUnixSocket(socketPath) {
  const directory = path.dirname(socketPath);
  await fs.mkdir(directory, {recursive:true, mode:0o700});
  const parent = await fs.lstat(directory);
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077)) {
    throw new Error("The send socket requires a private directory owned by the service user");
  }
  const stale = await fs.lstat(socketPath).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (stale && !stale.isSocket()) throw new Error("Send socket path already in use");
  if (stale) await fs.unlink(socketPath);
}

export async function listenForSends(handleSend, { socketPath, psk } = readSendEndpoint()) {
  // The daemon calls this only after acquiring exclusive ownership.
  if (!psk) await prepareUnixSocket(socketPath);
  const receive = async (req, res) => {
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
  };
  const server = psk
    ? https.createServer({ ...pipeTls, handshakeTimeout: 5000,
      pskCallback: (_socket, identity) => identity === pipeIdentity ? psk : null }, receive)
    : http.createServer(receive);
  server.listen(socketPath);
  await once(server, "listening");
  if (!psk) {
    try {
      await fs.chmod(socketPath, 0o600);
    } catch (error) {
      server.close();
      throw error;
    }
  }
  return server;
}

export function submitToDaemon(input, { socketPath, psk } = readSendEndpoint()) {
  const options = { socketPath, path: "/send", method: "POST", agent: false,
    headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(25_000) };
  if (psk) {
    Object.assign(options, pipeTls, {
      // A peer must prove the shared key. A trusted certificate is not a fallback.
      checkServerIdentity: (_hostname, certificate) => {
        if (certificate.raw) return new Error("The send pipe requires shared-key authentication");
      },
      pskCallback: () => ({ psk, identity: pipeIdentity })
    });
  }
  return new Promise(resolve => {
    const req = (psk ? https : http).request(options, res => {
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
