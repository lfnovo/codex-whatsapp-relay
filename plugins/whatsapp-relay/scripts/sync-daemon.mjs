import process from "node:process";

import {
  claimGlobalControllerOwner,
  releaseGlobalControllerOwner
} from "./controller-owner.mjs";
import { WhatsAppRuntime } from "./runtime.mjs";
import { SyncStateStore } from "./sync-state.mjs";

const HEARTBEAT_MS = 10_000;

const runtime = new WhatsAppRuntime({
  logLevel: process.env.WHATSAPP_LOG_LEVEL ?? "error"
});
const stateStore = new SyncStateStore();

let heartbeat = null;
let unsubscribe = null;
let shuttingDown = false;
let ownsLiveSession = false;

async function writeStatus(status = "running") {
  const summary = runtime.summary();
  await stateStore.setProcess({
    pid: process.pid,
    status,
    heartbeatAt: new Date().toISOString(),
    whatsappStatus: summary.status,
    freshness: summary.freshness,
    whatsappUserId: summary.user?.id ?? null,
    whatsappLastDisconnect: summary.lastDisconnect ?? null
  });
}

async function shutdown(code = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }

  await stateStore.clearProcess().catch((error) => {
    console.error("failed to clear sync-only process state", error);
  });

  if (ownsLiveSession) {
    await releaseGlobalControllerOwner().catch((error) => {
      console.error("failed to release live WhatsApp session ownership", error);
    });
    ownsLiveSession = false;
  }

  process.exit(code);
}

process.on("SIGTERM", () => {
  shutdown(0).catch((error) => {
    console.error("failed to stop WhatsApp sync-only daemon", error);
    process.exit(1);
  });
});

process.on("SIGINT", () => {
  shutdown(0).catch((error) => {
    console.error("failed to stop WhatsApp sync-only daemon", error);
    process.exit(1);
  });
});

try {
  await runtime.initialize();
  const ownership = await claimGlobalControllerOwner({
    mode: "sync-only"
  });
  if (!ownership.acquired) {
    const owner = ownership.owner;
    throw new Error(
      `The live WhatsApp session is already owned by ${owner?.mode ?? "controller"} from ${owner?.repoRoot ?? "another checkout"} (pid ${owner?.pid ?? "unknown"}).`
    );
  }
  ownsLiveSession = true;

  const startedAt = new Date().toISOString();
  await stateStore.setProcess({
    pid: process.pid,
    status: "starting",
    startedAt,
    heartbeatAt: startedAt
  });

  unsubscribe = runtime.on("connection.update", () => {
    writeStatus().catch((error) => {
      console.error("failed to update sync-only connection state", error);
    });
  });

  await runtime.start({ printQrToTerminal: false });
  await writeStatus();

  heartbeat = setInterval(() => {
    writeStatus().catch((error) => {
      console.error("failed to update sync-only heartbeat", error);
    });
  }, HEARTBEAT_MS);

  process.stdout.write("WhatsApp sync-only daemon started.\n");
} catch (error) {
  await stateStore.clearProcess().catch(() => {});
  if (ownsLiveSession) {
    await releaseGlobalControllerOwner().catch(() => {});
    ownsLiveSession = false;
  }

  if (!shuttingDown) {
    console.error(`failed to start WhatsApp sync-only daemon: ${error.message}`);
  }
  process.exit(shuttingDown ? 0 : 1);
}
