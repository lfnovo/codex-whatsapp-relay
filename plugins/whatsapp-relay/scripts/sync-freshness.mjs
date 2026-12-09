const HEARTBEAT_TIMEOUT_MS = 30_000;

export function syncFreshnessLines({ running, process }, now = Date.now()) {
  const stats = process.freshness;
  const heartbeat = Date.parse(process.heartbeatAt);
  const received = Date.parse(stats?.lastMessageBatchAt);
  const source = Date.parse(stats?.lastMessageBatchNewestAt);
  const recentlyReceivedOldMessages = now - received <= HEARTBEAT_TIMEOUT_MS &&
    received - source >= 5 * 60_000;
  let health;
  if (!running) health = "stopped";
  else if (!Number.isFinite(heartbeat)) health = "unknown";
  else if (now - heartbeat > HEARTBEAT_TIMEOUT_MS) health = "heartbeat_stale";
  else if (!stats) health = "unknown";
  else if (process.whatsappStatus !== "connected") health = "offline";
  else if (stats.saveErrorAt) health = "save_failed";
  else if (!stats.pendingNotificationsAt || stats.pendingBatches) health = "catching_up";
  else if (recentlyReceivedOldMessages) health = "receiving_delayed_messages";
  else if (stats.dirtySince) health = "awaiting_save";
  else health = "no_pending_observed";

  const lines = [`sync_health: ${health}`];
  if (!stats) return lines;
  const fields = {
    last_opened_at: stats.lastOpenedAt,
    last_disconnect_at: process.whatsappLastDisconnect?.at,
    server_pending_received_at: stats.pendingNotificationsAt,
    last_batch_received_at: stats.lastBatchReceivedAt,
    last_batch_applied_at: stats.lastBatchAppliedAt,
    last_message_batch_at: stats.lastMessageBatchAt,
    last_message_batch_newest_at: stats.lastMessageBatchNewestAt,
    pending_batches: stats.pendingBatches,
    oldest_pending_at: stats.oldestPendingAt,
    oldest_pending_seconds: stats.oldestPendingAt
      ? Math.max(0, Math.floor((now - Date.parse(stats.oldestPendingAt)) / 1000)) : null,
    cache_dirty_since: stats.dirtySince,
    last_saved_at: stats.lastSavedAt,
    newest_persisted_message_at: stats.newestPersistedMessageAt,
    last_save_error_at: stats.saveErrorAt,
    last_filter_error_at: stats.lastFilterErrorAt
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value != null) lines.push(`${key}: ${value}`);
  }
  return lines;
}
