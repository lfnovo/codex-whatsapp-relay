import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

import { Boom } from "@hapi/boom";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  useMultiFileAuthState
} from "@whiskeysockets/baileys";
import pino from "pino";

import { authDir, credsFile, ensureRuntimeDirs, runtimeFile, storeFile } from "./paths.mjs";
import { WhatsAppBlocklist } from "./blocklist.mjs";
import { normalizeTimestamp, WhatsAppStore } from "./store.mjs";

const require = createRequire(import.meta.url);
const QRCode = require("qrcode-terminal/vendor/QRCode");
const QRErrorCorrectLevel = require("qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel");

const VERTICAL_BLOCKS = {
  "00": " ",
  "10": "▀",
  "01": "▄",
  "11": "█"
};

function buildQrMatrix(value, quietZone = 2) {
  const qr = new QRCode(-1, QRErrorCorrectLevel.L);
  qr.addData(value);
  qr.make();

  const moduleCount = qr.getModuleCount();
  const size = moduleCount + quietZone * 2;
  const evenSize = size % 2 === 0 ? size : size + 1;
  const matrix = [];

  for (let row = 0; row < evenSize; row += 1) {
    const currentRow = [];

    for (let col = 0; col < evenSize; col += 1) {
      const qrRow = row - quietZone;
      const qrCol = col - quietZone;
      const isInBounds =
        qrRow >= 0 &&
        qrRow < moduleCount &&
        qrCol >= 0 &&
        qrCol < moduleCount;

      // QR scanners expect a light quiet zone around the code. Keep the
      // library's dark modules as-is and leave out-of-bounds cells light.
      currentRow.push(isInBounds ? qr.modules[qrRow][qrCol] : false);
    }

    matrix.push(currentRow);
  }

  return matrix;
}

function renderCompactQr(value) {
  const matrix = buildQrMatrix(value);
  const rows = [];

  for (let row = 0; row < matrix.length; row += 2) {
    let line = "";
    const lowerRow = matrix[row + 1] ?? [];

    for (let col = 0; col < matrix[row].length; col += 1) {
      const upperDark = matrix[row][col] ? "1" : "0";
      const lowerDark = lowerRow[col] ? "1" : "0";
      line += VERTICAL_BLOCKS[`${upperDark}${lowerDark}`];
    }

    rows.push(line);
  }

  return rows.join("\n");
}

function createLogger(level = "warn") {
  return pino(
    {
      level
    },
    pino.destination(2)
  );
}

function disconnectCode(error) {
  if (!error) {
    return null;
  }

  if (typeof error?.output?.statusCode === "number") {
    return error.output.statusCode;
  }

  if (typeof error?.data?.statusCode === "number") {
    return error.data.statusCode;
  }

  try {
    return new Boom(error).output.statusCode;
  } catch {
    return null;
  }
}

function disconnectLabel(code) {
  switch (code) {
    case DisconnectReason.loggedOut:
      return "logged_out";
    case DisconnectReason.connectionClosed:
      return "connection_closed";
    case DisconnectReason.connectionLost:
      return "connection_lost";
    case DisconnectReason.connectionReplaced:
      return "connection_replaced";
    case DisconnectReason.restartRequired:
      return "restart_required";
    case DisconnectReason.timedOut:
      return "timed_out";
    default:
      return code === null ? "unknown" : `code_${code}`;
  }
}

function payloadHasChat(payload, chatId) {
  if (!chatId) {
    return false;
  }

  if ((payload.chats ?? []).some((chat) => chat?.id === chatId)) {
    return true;
  }

  return (payload.messages ?? []).some((message) => message?.key?.remoteJid === chatId);
}

const identityFields = {
  messages: (item) => [item?.key?.remoteJid, item?.key?.remoteJidAlt,
    item?.key?.participant, item?.key?.participantAlt],
  contacts: (item) => [item?.id, item?.lidJid, item?.pnJid],
  chats: (item) => [item?.id, item?.lidJid, item?.pnJid]
};

export class WhatsAppRuntime {
  constructor({
    logLevel = "warn",
    blocklist = new WhatsAppBlocklist(),
    mappingDirectory = authDir
  } = {}) {
    this.logger = createLogger(logLevel);
    this.store = new WhatsAppStore(storeFile);
    this.blocklist = blocklist;
    this.mappingDirectory = mappingDirectory;
    this.events = new EventEmitter();
    this.socket = null;
    this.startPromise = null;
    this.shouldRenderQr = false;
    this.closing = false;
    this.ingestQueue = Promise.resolve();
    this.blocklistPoller = null;
    this.refreshPromise = null;
    this.pendingBatches = new Set();
    this.lastBatchReceivedAt = null;
    this.lastBatchAppliedAt = null;
    this.lastMessageBatchAt = null;
    this.lastMessageBatchNewestAt = null;
    this.lastOpenedAt = null;
    this.pendingNotificationsAt = null;
    this.lastFilterErrorAt = null;
    this.state = {
      status: "idle",
      hasCreds: existsSync(credsFile),
      user: null,
      lastQrAt: null,
      currentQrText: null,
      lastDisconnect: null,
      authDir,
      runtimeFile
    };
  }

  async initialize() {
    await ensureRuntimeDirs();
    await Promise.all([
      this.store.load(),
      this.blocklist.loadIfChanged({ force: true })
    ]);
  }

  hasSavedCreds() {
    return existsSync(credsFile);
  }

  summary() {
    return {
      ...this.state,
      freshness: {
        lastOpenedAt: this.lastOpenedAt,
        pendingNotificationsAt: this.pendingNotificationsAt,
        lastBatchReceivedAt: this.lastBatchReceivedAt,
        lastBatchAppliedAt: this.lastBatchAppliedAt,
        lastMessageBatchAt: this.lastMessageBatchAt,
        lastMessageBatchNewestAt: this.lastMessageBatchNewestAt,
        pendingBatches: this.pendingBatches.size,
        oldestPendingAt: this.pendingBatches.values().next().value?.receivedAt ?? null,
        lastFilterErrorAt: this.lastFilterErrorAt,
        ...this.store.diskStatus
      },
      hasCreds: this.hasSavedCreds(),
      recentChatCount: Object.keys(this.store.data.chats ?? {}).length,
      blocklist: this.blocklist.summary()
    };
  }

  #queueIngest(label, task) {
    const run = this.ingestQueue.then(task);
    this.ingestQueue = run.catch((error) => {
      console.error(`failed to ${label}`, error);
    });
    return run;
  }

  async #refreshBlocklist({ force = false } = {}) {
    const changed = await this.blocklist.loadIfChanged({ force });
    if (this.blocklist.invalidLines.length) {
      console.error(
        `WhatsApp blocklist ignored invalid line(s): ${this.blocklist.invalidLines.join(", ")}`
      );
    }

    await this.blocklist.resolveLocalMappings(this.mappingDirectory);
    let resolutionError;
    try {
      if (this.socket) {
        const ids = new Set(this.store.listStoredJids());
        for (const batch of this.pendingBatches) {
          for (const [kind, items] of Object.entries(batch.items)) {
            for (const item of items) {
              for (const id of identityFields[kind](item)) if (id) ids.add(id);
            }
          }
        }
        await this.blocklist.resolveJids([...ids], this.socket);
      }
    } catch (error) {
      resolutionError = error;
    }
    // Known identities must be purged even when a network lookup fails.
    // Every poll retries cleanup, independently of the file's modification time.
    const purged = await this.#queueIngest("apply updated identity mappings", async () => {
      await this.blocklist.loadIfChanged();
      const result = this.store.purgeBlocked((jid) => this.blocklist.isBlockedJidSync(jid));
      if (result.changed) await this.store.flushSave();
      for (const batch of this.pendingBatches) {
        if (batch.classified) this.#applyBatch(batch);
      }
      return result;
    });
    if (resolutionError) throw resolutionError;
    return {
      changed,
      purged,
      ...this.blocklist.summary()
    };
  }

  refreshBlocklist(options = {}) {
    if (!this.refreshPromise) {
      this.refreshPromise = this.#refreshBlocklist(options).catch((error) => {
        this.lastFilterErrorAt = new Date().toISOString();
        throw error;
      }).finally(() => { this.refreshPromise = null; });
    }
    return this.refreshPromise;
  }

  async prepareCachedRead() {
    return this.#queueIngest("filter WhatsApp cached read", async () => {
      await this.store.reloadIfChanged();
      await this.blocklist.resolveLocalMappings(this.mappingDirectory);
      // MCP readers never rewrite the cache owned by the live daemon.
      return this.store.purgeBlocked(
        (jid) => this.blocklist.isBlockedJidSync(jid), { persist: false }
      );
    });
  }

  // Local-only classification keeps independent items moving during network
  // outages. Pending payloads live only in memory and are never emitted raw.
  receiveBatch(event, metadata, items) {
    const receivedAt = new Date().toISOString();
    const batch = { event, metadata, items, receivedAt };
    this.lastBatchReceivedAt = receivedAt;
    if (event === "messages.upsert" && items.messages.length) {
      let newest = 0;
      for (const message of items.messages) {
        const timestamp = normalizeTimestamp(message.messageTimestamp);
        if (timestamp > newest && timestamp < 8640000000000) newest = timestamp;
      }
      this.lastMessageBatchAt = receivedAt;
      this.lastMessageBatchNewestAt = newest ? new Date(newest * 1000).toISOString() : null;
    }
    this.pendingBatches.add(batch);
    return this.#queueIngest("classify incoming batch", async () => {
      batch.classified = true;
      await this.blocklist.loadIfChanged();
      this.#applyBatch(batch);
    });
  }

  #applyBatch(batch) {
    const ready = {};
    let waiting = false;
    let count = 0;
    for (const [kind, items] of Object.entries(batch.items)) {
      const deferred = [];
      ready[kind] = [];
      for (const item of items) {
        const ids = identityFields[kind](item);
        if (ids.some((id) => this.blocklist.isBlockedJidSync(id))) continue;
        if (ids.some((id) => this.blocklist.needsResolution(id))) {
          deferred.push(item);
        } else {
          ready[kind].push(item);
          count++;
        }
      }
      batch.items[kind] = deferred;
      if (deferred.length) waiting = true;
    }
    if (!waiting) this.pendingBatches.delete(batch);
    if (!count && waiting) return;
    this.lastBatchAppliedAt = new Date().toISOString();
    if (batch.event === "messaging-history.set") {
      const payload = { ...batch.metadata, ...ready };
      if (waiting) payload.isLatest = false;
      this.store.ingestHistory(payload);
      this.events.emit(batch.event, payload);
    } else if (ready.messages) {
      for (const item of ready.messages) this.store.ingestMessage(item);
      if (count) this.events.emit(batch.event, { ...batch.metadata, messages: ready.messages });
    } else {
      for (const contact of ready.contacts ?? []) this.store.upsertContact(contact);
      for (const chat of ready.chats ?? []) this.store.upsertChat(chat);
      if (count) this.events.emit(batch.event, ready.contacts ?? ready.chats);
    }
  }

  async start({ printQrToTerminal = false, force = false } = {}) {
    this.shouldRenderQr = printQrToTerminal;

    if (this.startPromise && !force) {
      return this.startPromise;
    }

    this.startPromise = this.#startInternal({ printQrToTerminal }).finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  async #startInternal({ printQrToTerminal }) {
    await this.initialize();
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestWaWebVersion();

    this.state.status = "connecting";
    this.state.hasCreds = this.hasSavedCreds();

    const socket = makeWASocket({
      auth: state,
      version,
      browser: Browsers.macOS("Chrome"),
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      logger: this.logger
    });

    this.attachSocket(socket, { printQrToTerminal, saveCreds });
    return socket;
  }

  attachSocket(socket, { printQrToTerminal = false, saveCreds }) {
    this.pendingNotificationsAt = null;
    this.socket = socket;
    this.events.emit("socket.ready", socket);

    socket.ev.on("creds.update", async () => {
      await saveCreds();
      this.state.hasCreds = this.hasSavedCreds();
      this.events.emit("creds.update", this.summary());
    });

    socket.ev.on("messaging-history.set", (payload) => {
      const { contacts = [], chats = [], messages = [], ...metadata } = payload;
      this.receiveBatch("messaging-history.set", metadata, { contacts, chats, messages });
    });
    for (const kind of ["contacts", "chats"]) {
      for (const action of ["upsert", "update"]) {
        const event = `${kind}.${action}`;
        socket.ev.on(event, (items) => this.receiveBatch(event, {}, { [kind]: items }));
      }
    }

    socket.ev.on("connection.update", (update) => {
      if (socket !== this.socket) return;
      if (update.receivedPendingNotifications) this.pendingNotificationsAt = new Date().toISOString();
      if (update.qr) {
        this.state.lastQrAt = new Date().toISOString();
        this.state.status = "awaiting_qr_scan";
        this.state.currentQrText = this.#renderQr(update.qr);
        if (printQrToTerminal) {
          process.stdout.write(
            "\nScan this QR code from WhatsApp on your phone.\n\n"
          );
          process.stdout.write(`${this.state.currentQrText}\n`);
          process.stdout.write(
            "\nWhatsApp -> Settings -> Linked Devices -> Link a Device\n\n"
          );
        }
      }

      if (update.connection === "open") {
        this.state.status = "connected";
        this.state.user = socket.user ?? null;
        this.lastOpenedAt = new Date().toISOString();
        this.state.currentQrText = null;
        this.state.hasCreds = this.hasSavedCreds();
        this.store.updateMeta({
          lastConnection: {
            openedAt: new Date().toISOString(),
            user: socket.user ?? null
          }
        });
        this.refreshBlocklist({ force: true }).catch(() => {});
        if (!this.blocklistPoller) {
          this.blocklistPoller = setInterval(() => {
            this.refreshBlocklist().catch(() => {});
          }, 10_000);
          this.blocklistPoller.unref?.();
        }
      }

      if (update.connection === "close") {
        const code = disconnectCode(update.lastDisconnect?.error);
        const label = disconnectLabel(code);
        this.state.status =
          code === DisconnectReason.loggedOut ? "logged_out" : "disconnected";
        if (code === DisconnectReason.loggedOut) {
          this.state.currentQrText = null;
        }
        this.state.lastDisconnect = {
          code,
          label,
          at: new Date().toISOString()
        };
        this.state.user = code === DisconnectReason.loggedOut ? null : this.state.user;

        if (
          !this.closing &&
          code !== DisconnectReason.loggedOut &&
          code !== DisconnectReason.connectionReplaced
        ) {
          setTimeout(() => {
            this.start({ printQrToTerminal: false, force: true }).catch((error) => {
              console.error("failed to reconnect WhatsApp runtime", error);
            });
          }, 1500);
        }
      }

      this.events.emit("connection.update", update);
    });

    socket.ev.on("messages.upsert", (payload) => {
      const { messages = [], ...metadata } = payload;
      this.receiveBatch("messages.upsert", metadata, { messages });
    });

    return socket;
  }

  on(eventName, listener) {
    this.events.on(eventName, listener);
    return () => {
      this.events.off(eventName, listener);
    };
  }

  async waitForConnection(timeoutMs = 20_000) {
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      if (this.state.status === "connected" && this.socket) {
        return this.socket;
      }

      if (this.state.status === "logged_out") {
        throw new Error("WhatsApp session was logged out. Re-run the QR auth flow.");
      }

      await delay(250);
    }

    throw new Error(
      `Timed out waiting for WhatsApp to connect. Current status: ${this.state.status}.`
    );
  }

  async ensureConnected(timeoutMs = 20_000) {
    if (this.state.status === "connected" && this.socket) {
      return this.socket;
    }

    if (!this.hasSavedCreds()) {
      throw new Error(
        "WhatsApp is not authenticated yet. Call `whatsapp_start_auth` and scan the QR code first."
      );
    }

    await this.start({ printQrToTerminal: false });
    return this.waitForConnection(timeoutMs);
  }

  async downloadMediaBuffer(message) {
    const socket = await this.ensureConnected();
    return downloadMediaMessage(message, "buffer", {}, {
      logger: this.logger,
      reuploadRequest: socket.updateMediaMessage
    });
  }

  async startAuthFlow(timeoutMs = 20_000) {
    if (this.state.status === "connected" && this.socket) {
      return {
        status: "connected",
        user: this.socket.user ?? this.state.user,
        qrText: null
      };
    }

    if (this.state.currentQrText) {
      return {
        status: "awaiting_qr_scan",
        user: null,
        qrText: this.state.currentQrText
      };
    }

    await this.start({ printQrToTerminal: false });

    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (this.state.status === "connected") {
        return {
          status: "connected",
          user: this.socket?.user ?? this.state.user,
          qrText: null
        };
      }

      if (this.state.currentQrText) {
        return {
          status: "awaiting_qr_scan",
          user: null,
          qrText: this.state.currentQrText
        };
      }

      await delay(250);
    }

    throw new Error(
      `Timed out waiting for WhatsApp auth to start. Current status: ${this.state.status}.`
    );
  }

  async syncChatHistory({ chatId, count = 50, timeoutMs = 20_000 }) {
    const socket = await this.ensureConnected();
    const oldestMessage = this.store.getOldestMessage(chatId);

    if (!oldestMessage) {
      throw new Error(
        `No cached messages found for ${chatId}. Read or sync the chat once before requesting older history.`
      );
    }

    if (!oldestMessage.timestamp) {
      throw new Error(
        `The oldest cached message for ${chatId} has no timestamp, so older history cannot be requested.`
      );
    }

    const beforeCount = this.store.getMessageCount(chatId);
    this.store.ensureMessageCapacity(chatId, beforeCount + count + 25);

    const requestSession = {
      current: null
    };
    const syncResultPromise = this.#waitForHistorySync({
      chatId,
      getSessionId: () => requestSession.current,
      timeoutMs
    });

    requestSession.current = await socket.fetchMessageHistory(
      count,
      {
        remoteJid: oldestMessage.chatId,
        id: oldestMessage.id,
        fromMe: oldestMessage.fromMe,
        participant: oldestMessage.participant ?? undefined
      },
      oldestMessage.timestamp
    );

    const syncResult = await syncResultPromise;
    const oldestAfter = this.store.getOldestMessage(chatId);

    return {
      ...syncResult,
      sessionId: requestSession.current,
      beforeCount,
      afterCount: this.store.getMessageCount(chatId),
      oldestTimestampBefore: oldestMessage.timestamp,
      oldestTimestampAfter: oldestAfter?.timestamp ?? oldestMessage.timestamp,
      retentionLimit: this.store.getMessageLimit(chatId)
    };
  }

  #waitForHistorySync({ chatId, getSessionId, timeoutMs = 20_000 }) {
    return new Promise((resolve, reject) => {
      const bufferedPayloads = [];
      let done = false;
      let receivedAny = false;
      let idleTimer = null;
      let bufferDrainTimer = null;

      const summary = {
        events: 0,
        chats: 0,
        contacts: 0,
        messages: 0,
        lastProgress: null,
        isLatest: false,
        timedOut: false
      };

      const cleanup = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }

        if (bufferDrainTimer) {
          clearInterval(bufferDrainTimer);
          bufferDrainTimer = null;
        }

        clearTimeout(timeoutTimer);
        this.events.off("messaging-history.set", onHistory);
      };

      const finish = (result) => {
        if (done) {
          return;
        }

        done = true;
        cleanup();
        resolve(result);
      };

      const fail = (error) => {
        if (done) {
          return;
        }

        done = true;
        cleanup();
        reject(error);
      };

      const scheduleIdleFinish = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
        }

        idleTimer = setTimeout(() => {
          finish(summary);
        }, 750);
      };

      const maybeHandlePayload = (payload) => {
        const expectedSessionId = getSessionId();
        if (!expectedSessionId) {
          bufferedPayloads.push(payload);
          return;
        }

        const sessionMatches = payload.peerDataRequestSessionId === expectedSessionId;
        const chatMatches = payloadHasChat(payload, chatId);

        if (!sessionMatches && !(payload.peerDataRequestSessionId == null && chatMatches)) {
          return;
        }

        receivedAny = true;
        summary.events += 1;
        summary.chats += (payload.chats ?? []).filter((chat) => chat?.id === chatId).length;
        summary.contacts += (payload.contacts ?? []).length;
        summary.messages += (payload.messages ?? []).filter(
          (message) => message?.key?.remoteJid === chatId
        ).length;
        summary.lastProgress = payload.progress ?? summary.lastProgress;
        summary.isLatest = payload.isLatest ?? summary.isLatest;

        if (payload.isLatest === true) {
          finish(summary);
          return;
        }

        scheduleIdleFinish();
      };

      const onHistory = (payload) => {
        maybeHandlePayload(payload);
      };

      const timeoutTimer = setTimeout(() => {
        if (receivedAny) {
          finish({
            ...summary,
            timedOut: true
          });
          return;
        }

        fail(new Error(`Timed out waiting for older history for ${chatId}.`));
      }, timeoutMs);

      this.events.on("messaging-history.set", onHistory);
      bufferDrainTimer = setInterval(() => {
        if (!getSessionId() || !bufferedPayloads.length) {
          return;
        }

        for (const payload of bufferedPayloads.splice(0)) {
          maybeHandlePayload(payload);
        }
      }, 100);
    });
  }

  #renderQr(value) {
    return renderCompactQr(value);
  }
}
