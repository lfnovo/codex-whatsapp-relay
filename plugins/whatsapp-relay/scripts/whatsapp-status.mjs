import { syncFreshnessLines } from "./sync-freshness.mjs";
import { ControllerConfigStore } from "./controller-config.mjs";
import { getControllerProcessStatus } from "./controller-process.mjs";
import { WhatsAppRuntime } from "./runtime.mjs";
import { getSyncProcessStatus } from "./sync-process.mjs";

const runtime = new WhatsAppRuntime({
  logLevel: process.env.WHATSAPP_LOG_LEVEL ?? "error"
});
const controllerConfigStore = new ControllerConfigStore();

if (!runtime.hasSavedCreds()) {
  process.stdout.write("status: not_authenticated\n");
  process.stdout.write("next: use `whatsapp_start_auth` in Codex or run `npm run whatsapp:auth`\n");
  process.exit(0);
}

const [controllerConfig, controllerProcessStatus, syncProcessStatus] = await Promise.all([
  controllerConfigStore.load(),
  getControllerProcessStatus(),
  getSyncProcessStatus()
]);

if (controllerConfig.enabled && controllerProcessStatus.running) {
  process.stdout.write(
    `status: ${
      controllerProcessStatus.process.whatsappStatus ?? "connected_via_bridge"
    }\n`
  );
  process.stdout.write("live_session_owner: controller_bridge\n");
  if (controllerProcessStatus.process.whatsappUserId) {
    process.stdout.write(`user: ${controllerProcessStatus.process.whatsappUserId}\n`);
  }
  if (controllerProcessStatus.process.whatsappLastDisconnect?.label) {
    process.stdout.write(
      `last_disconnect: ${controllerProcessStatus.process.whatsappLastDisconnect.label}\n`
    );
  }
  process.exit(0);
}

if (syncProcessStatus.running) {
  process.stdout.write(
    `status: ${syncProcessStatus.process.whatsappStatus ?? "connected_in_background"}\n`
  );
  process.stdout.write("live_session_owner: sync-only\n");
  process.stdout.write(syncFreshnessLines(syncProcessStatus).join("\n") + "\n");
  process.stdout.write("codex_control: disabled\n");
  process.stdout.write(`outbound_messages: ${syncProcessStatus.process.remoteSendEnabled ? "authorized_remote_only" : "disabled"}\n`);
  if (syncProcessStatus.process.whatsappUserId) {
    process.stdout.write(`user: ${syncProcessStatus.process.whatsappUserId}\n`);
  }
  if (syncProcessStatus.process.whatsappLastDisconnect?.label) {
    process.stdout.write(
      `last_disconnect: ${syncProcessStatus.process.whatsappLastDisconnect.label}\n`
    );
  }
  process.exit(0);
}

await runtime.start({ printQrToTerminal: false });

try {
  const socket = await runtime.waitForConnection(20_000);
  process.stdout.write("status: connected\n");
  process.stdout.write(`user: ${socket.user?.id ?? "unknown"}\n`);
  process.exit(0);
} catch (error) {
  const summary = runtime.summary();
  process.stdout.write(`status: ${summary.status}\n`);
  if (summary.lastDisconnect?.label) {
    process.stdout.write(`last_disconnect: ${summary.lastDisconnect.label}\n`);
  }
  process.stdout.write(
    "next: use `whatsapp_start_auth` in Codex or rerun `npm run whatsapp:auth` if the session was logged out\n"
  );
  process.exit(1);
}
