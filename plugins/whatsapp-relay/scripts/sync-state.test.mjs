import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SyncStateStore } from "./sync-state.mjs";

test("SyncStateStore persists private process state and clears it", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whatsapp-sync-state-"));
  const filePath = path.join(directory, "sync-state.json");
  const store = new SyncStateStore(filePath);

  await store.setProcess({
    pid: 1234,
    status: "running",
    whatsappStatus: "connected"
  });

  const reloaded = new SyncStateStore(filePath);
  await reloaded.load();
  assert.equal(reloaded.data.process.pid, 1234);
  assert.equal(reloaded.data.process.status, "running");
  assert.equal(reloaded.data.process.whatsappStatus, "connected");

  if (process.platform !== "win32") {
    const mode = (await fs.stat(filePath)).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  await reloaded.clearProcess();
  assert.equal(reloaded.data.process.pid, null);
  assert.equal(reloaded.data.process.status, "stopped");

  await fs.rm(directory, { recursive: true, force: true });
});
