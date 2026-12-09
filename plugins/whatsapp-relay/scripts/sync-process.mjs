import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";

import { getGlobalControllerOwner } from "./controller-owner.mjs";
import {
  repoRoot,
  syncDaemonScript,
  syncLogFile
} from "./paths.mjs";
import { SyncStateStore } from "./sync-state.mjs";

function isPidRunning(pid) {
  if (!pid) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function getSyncProcessStatus() {
  const stateStore = new SyncStateStore();
  await stateStore.load();
  const processState = stateStore.data.process;
  const running = isPidRunning(processState.pid);

  if (!running && processState.pid) {
    await stateStore.clearProcess();
  }

  return {
    running,
    pid: running ? processState.pid : null,
    process: running ? processState : stateStore.data.process
  };
}

export async function startSyncDaemon() {
  const current = await getSyncProcessStatus();
  if (current.running) {
    return current;
  }

  const globalOwner = await getGlobalControllerOwner();
  if (globalOwner) {
    const mode = globalOwner.mode ?? "controller";
    throw new Error(
      `The live WhatsApp session is already owned by ${mode} from ${globalOwner.repoRoot} (pid ${globalOwner.pid}). Stop it before starting sync-only mode.`
    );
  }

  const logHandle = await fs.open(syncLogFile, "a");
  const child = spawn(process.execPath, [syncDaemonScript], {
    cwd: repoRoot,
    detached: true,
    env: process.env,
    stdio: ["ignore", logHandle.fd, logHandle.fd]
  });

  child.unref();
  await logHandle.close();

  for (let attempt = 0; attempt < 20; attempt += 1) {
    await delay(250);
    const status = await getSyncProcessStatus();
    if (status.running && status.pid === child.pid) {
      return status;
    }
  }

  throw new Error(
    `Sync-only daemon did not report healthy startup. Check ${syncLogFile}.`
  );
}

export async function stopSyncDaemon() {
  const stateStore = new SyncStateStore();
  const current = await getSyncProcessStatus();
  if (!current.pid) {
    return current;
  }

  try {
    process.kill(current.pid, "SIGTERM");
  } catch (error) {
    if (error?.code !== "ESRCH") {
      throw error;
    }
  }

  for (let attempt = 0; attempt < 20; attempt += 1) {
    await delay(250);
    const status = await getSyncProcessStatus();
    if (!status.running) {
      return status;
    }
  }

  try {
    process.kill(current.pid, "SIGKILL");
  } catch (error) {
    if (error?.code !== "ESRCH") {
      throw error;
    }
  }

  await stateStore.clearProcess();
  return getSyncProcessStatus();
}
