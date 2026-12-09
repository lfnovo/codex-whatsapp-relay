import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
export const pluginRoot = path.resolve(scriptDir, "..");
export const repoRoot = path.resolve(pluginRoot, "..", "..");
export const dataDir = path.join(pluginRoot, "data");
export const authDir = path.join(dataDir, "auth");
export const storeFile = path.join(dataDir, "store.json");
export const runtimeFile = path.join(dataDir, "runtime.json");
export const credsFile = path.join(authDir, "creds.json");
export const contactBindingsFile = path.join(dataDir, "contact-bindings.json");
export const controllerConfigFile = path.join(dataDir, "controller-config.json");
export const controllerStateFile = path.join(dataDir, "controller-state.json");
export const controllerLogFile = path.join(dataDir, "controller.log");
export const controllerOutboxDir = path.join(dataDir, "controller-outbox");
export const controllerOutboxFailedDir = path.join(dataDir, "controller-outbox.failed");
export const controllerDaemonScript = path.join(scriptDir, "controller-daemon.mjs");
export const syncStateFile = path.join(dataDir, "sync-state.json");
export const syncLogFile = path.join(dataDir, "sync.log");
export const syncDaemonScript = path.join(scriptDir, "sync-daemon.mjs");
export const blocklistFile =
  process.env.WHATSAPP_RELAY_BLOCKLIST_FILE ??
  path.join(
    process.env.HOME ?? repoRoot,
    ".config",
    "whatsapp-relay",
    "blocklist.txt"
  );
export const globalControllerOwnerFile = path.join(
  process.env.HOME ?? repoRoot,
  ".codex",
  "plugins",
  "whatsapp-relay",
  "controller-owner.json"
);

export async function ensureRuntimeDirs() {
  process.umask(0o077);

  for (const directory of [
    dataDir,
    authDir,
    controllerOutboxDir,
    controllerOutboxFailedDir
  ]) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
  }
}
