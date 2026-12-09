import fs from "node:fs/promises";
import path from "node:path";

import { syncStateFile } from "./paths.mjs";

function defaultProcess() {
  return {
    pid: null,
    status: "stopped",
    startedAt: null,
    heartbeatAt: null,
    whatsappStatus: "idle",
    freshness: null,
    whatsappUserId: null,
    whatsappLastDisconnect: null
  };
}

function normalizeState(value = {}) {
  return {
    process: {
      ...defaultProcess(),
      ...(value.process ?? {})
    }
  };
}

export class SyncStateStore {
  constructor(filePath = syncStateFile) {
    this.filePath = filePath;
    this.data = normalizeState();
    this.queue = Promise.resolve();
  }

  async load() {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      this.data = normalizeState(JSON.parse(raw));
      await fs.chmod(this.filePath, 0o600);
    } catch (error) {
      if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) {
        throw error;
      }
      this.data = normalizeState();
    }

    return this.data;
  }

  async save() {
    const directory = path.dirname(this.filePath);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);

    this.data = normalizeState(this.data);
    const tempFile = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${Date.now()}.tmp`
    );
    await fs.writeFile(tempFile, JSON.stringify(this.data, null, 2), {
      mode: 0o600
    });
    await fs.rename(tempFile, this.filePath);
    await fs.chmod(this.filePath, 0o600);
    return this.data;
  }

  async mutate(mutator) {
    const run = this.queue.then(async () => {
      await this.load();
      await mutator(this.data);
      return this.save();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async setProcess(partial = {}) {
    return this.mutate((data) => {
      data.process = {
        ...data.process,
        ...partial
      };
    });
  }

  async clearProcess() {
    return this.mutate((data) => {
      data.process = defaultProcess();
    });
  }
}
