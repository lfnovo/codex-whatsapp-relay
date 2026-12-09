import fs from "node:fs/promises";
import path from "node:path";

import { blocklistFile } from "./paths.mjs";

const DIRECT_JID_SERVERS = new Set([
  "s.whatsapp.net",
  "hosted",
  "lid",
  "hosted.lid"
]);

function jidParts(value) {
  if (typeof value !== "string") {
    return null;
  }

  const separator = value.lastIndexOf("@");
  if (separator <= 0) {
    return null;
  }

  const local = value.slice(0, separator);
  const server = value.slice(separator + 1).toLowerCase();
  const user = local.split(":")[0];
  if (!user || !server) {
    return null;
  }

  return {
    user,
    server,
    key: `${user}@${server}`
  };
}

export function normalizePhoneNumber(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length >= 8 ? digits : null;
}

// WhatsApp may retain the pre-migration ID for Brazilian mobile numbers.
// Do not infer country codes or rewrite Brazilian landlines.
export function phoneNumberVariants(number) {
  if (/^55[1-9]\d9[6-9]\d{7}$/.test(number)) {
    return [number, number.slice(0, 4) + number.slice(5)];
  }
  if (/^55[1-9]\d[6-9]\d{7}$/.test(number)) {
    return [number, number.slice(0, 4) + "9" + number.slice(4)];
  }
  return [number];
}

export function normalizeDirectJid(value) {
  const parts = jidParts(value?.trim());
  if (!parts || !DIRECT_JID_SERVERS.has(parts.server)) {
    return null;
  }
  return parts.key;
}

export function parseBlocklist(text) {
  const phoneNumbers = new Set();
  const explicitJids = new Set();
  const invalidLines = [];

  for (const [index, rawLine] of String(text ?? "").split(/\r?\n/).entries()) {
    const line = rawLine.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    if (line.includes("@")) {
      const jid = normalizeDirectJid(line);
      if (jid) {
        explicitJids.add(jid);
      } else {
        invalidLines.push(index + 1);
      }
      continue;
    }

    const phoneNumber = normalizePhoneNumber(line);
    if (phoneNumber) {
      phoneNumbers.add(phoneNumber);
    } else {
      invalidLines.push(index + 1);
    }
  }

  return {
    phoneNumbers,
    explicitJids,
    invalidLines
  };
}

export class WhatsAppBlocklist {
  constructor(filePath = blocklistFile, { retryDelayMs = 10_000, lookupTimeoutMs = 5_000, readOnly = false } = {}) {
    this.readOnly = readOnly;
    this.retryDelayMs = retryDelayMs;
    this.lookupTimeoutMs = lookupTimeoutMs;
    this.lookups = new WeakMap();
    this.verifiedLids = new Set();
    this.retryAfter = new Map();
    this.filePath = filePath;
    this.phoneNumbers = new Set();
    this.phoneAliases = new Set();
    this.explicitJids = new Set();
    this.resolvedJids = new Set();
    this.resolvedPhoneNumbers = new Set();
    this.invalidLines = [];
    this.loadedMtimeMs = null;
    this.loadPromise = null;
  }

  async loadIfChanged({ force = false } = {}) {
    if (this.loadPromise) {
      return this.loadPromise;
    }

    this.loadPromise = this.#loadIfChanged({ force }).finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  async #loadIfChanged({ force }) {
    try {
      const stat = await fs.stat(this.filePath);
      if (!force && stat.mtimeMs === this.loadedMtimeMs) {
        return false;
      }

      const parsed = parseBlocklist(await fs.readFile(this.filePath, "utf8"));
      this.phoneNumbers = parsed.phoneNumbers;
      const numbers = [...parsed.phoneNumbers];
      for (const jid of parsed.explicitJids) {
        const parts = jidParts(jid);
        if (["s.whatsapp.net", "hosted"].includes(parts.server)) numbers.push(parts.user);
      }
      this.phoneAliases = new Set(numbers.flatMap(phoneNumberVariants));
      this.explicitJids = parsed.explicitJids;
      this.resolvedJids = new Set(parsed.explicitJids);
      this.resolvedPhoneNumbers = new Set();
      this.retryAfter.clear();
      this.verifiedLids.clear();
      this.invalidLines = parsed.invalidLines;
      this.loadedMtimeMs = stat.mtimeMs;
      if (!this.readOnly) await fs.chmod(this.filePath, 0o600);
      return true;
    } catch (error) {
      if (this.readOnly || error?.code !== "ENOENT") {
        throw error;
      }

      const changed =
        this.loadedMtimeMs !== null ||
        this.phoneNumbers.size > 0 ||
        this.explicitJids.size > 0;
      this.phoneNumbers = new Set();
      this.phoneAliases = new Set();
      this.explicitJids = new Set();
      this.resolvedJids = new Set();
      this.resolvedPhoneNumbers = new Set();
      this.retryAfter.clear();
      this.verifiedLids.clear();
      this.invalidLines = [];
      this.loadedMtimeMs = null;
      return changed;
    }
  }

  isBlockedJidSync(jid) {
    const parts = jidParts(jid);
    if (!parts || !DIRECT_JID_SERVERS.has(parts.server)) {
      return false;
    }

    if (this.resolvedJids.has(parts.key)) {
      return true;
    }

    if (parts.server === "s.whatsapp.net" || parts.server === "hosted") {
      return this.phoneAliases.has(parts.user);
    }

    return false;
  }

  async isBlockedJid(jid, socket) {
    await this.loadIfChanged();
    if (this.isBlockedJidSync(jid)) {
      return true;
    }

    const parts = jidParts(jid);
    if (
      !parts ||
      (parts.server !== "lid" && parts.server !== "hosted.lid") ||
      !socket?.signalRepository?.lidMapping
    ) {
      return false;
    }

    const pn = await socket.signalRepository.lidMapping.getPNForLID(jid);
    const pnParts = jidParts(pn);
    if (!pnParts || !this.phoneAliases.has(pnParts.user)) {
      return false;
    }

    this.resolvedJids.add(parts.key);
    return true;
  }

  // Read only identity mappings, never auth credentials or session keys.
  async resolveLocalMappings(directory, { reload = true } = {}) {
    if (reload) await this.loadIfChanged();
    const policy = this.phoneAliases;
    for (const number of policy) {
      try {
        const lid = JSON.parse(await fs.readFile(
          path.join(directory, `lid-mapping-${number}.json`), "utf8"
        ));
        if (policy !== this.phoneAliases) return;
        if (typeof lid === "string" && /^\d+$/.test(lid)) {
          this.resolvedJids.add(`${lid}@lid`);
          this.resolvedJids.add(`${lid}@hosted.lid`);
          this.resolvedPhoneNumbers.add(number);
        }
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
  }

  needsResolution(jid) {
    const parts = jidParts(jid);
    return parts && ["lid", "hosted.lid"].includes(parts.server) &&
      this.resolvedPhoneNumbers.size < this.phoneAliases.size &&
      !this.resolvedJids.has(parts.key) && !this.verifiedLids.has(parts.key);
  }

  // Baileys does not accept an AbortSignal here. Bound our wait while sharing
  // one underlying lookup per direction/socket until the library settles it.
  async lookup(mapping, method, ids) {
    let active = this.lookups.get(mapping);
    if (!active) {
      active = new Map();
      this.lookups.set(mapping, active);
    }
    if (!active.has(method)) {
      let timer;
      const lookup = Promise.resolve().then(() => mapping[method](ids)).finally(() => {
        clearTimeout(timer);
        active.delete(method);
      });
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Identity lookup timed out")), this.lookupTimeoutMs);
      });
      active.set(method, Promise.race([lookup, deadline]));
    }
    return active.get(method);
  }

  async resolveJids(jids, socket) {
    await this.loadIfChanged();
    const mapping = socket?.signalRepository?.lidMapping;
    if (!mapping || (!this.phoneNumbers.size && !this.explicitJids.size)) {
      return;
    }

    const policy = this.phoneAliases;
    const lidJids = [...new Set(jids)]
      .filter(Boolean)
      .filter((jid) => {
        const parts = jidParts(jid);
        return (
          parts &&
          (parts.server === "lid" || parts.server === "hosted.lid") &&
          !this.resolvedJids.has(parts.key) && !this.verifiedLids.has(parts.key)
        );
      });

    if (lidJids.length) {
      const pairs = (await this.lookup(mapping, "getPNsForLIDs", lidJids)) ?? [];
      if (policy !== this.phoneAliases) return;
      for (const { lid, pn } of pairs) {
        const lidParts = jidParts(lid);
        const pnParts = jidParts(pn);
        if (lidParts && pnParts && this.phoneAliases.has(pnParts.user)) {
          this.resolvedJids.add(`${lidParts.user}@lid`);
          this.resolvedJids.add(`${lidParts.user}@hosted.lid`);
        } else if (lidParts && pnParts) {
          this.verifiedLids.add(lidParts.key);
        }
      }
    }

    const unresolvedPhoneNumbers = [...this.phoneAliases].filter(
      (number) => !this.resolvedPhoneNumbers.has(number) &&
        Date.now() >= (this.retryAfter.get(number) ?? 0)
    );
    if (unresolvedPhoneNumbers.length) {
      const pnJids = unresolvedPhoneNumbers.map(
        (number) => `${number}@s.whatsapp.net`
      );
      // A miss is retryable. Only successful mappings count as resolved.
      for (const number of unresolvedPhoneNumbers) {
        this.retryAfter.set(number, Date.now() + this.retryDelayMs);
      }
      const pairs = (await this.lookup(mapping, "getLIDsForPNs", pnJids)) ?? [];
      if (policy !== this.phoneAliases) return;
      for (const { lid, pn } of pairs) {
        const lidParts = jidParts(lid);
        const pnParts = jidParts(pn);
        if (lidParts && pnParts && this.phoneAliases.has(pnParts.user)) {
          this.resolvedJids.add(`${lidParts.user}@lid`);
          this.resolvedJids.add(`${lidParts.user}@hosted.lid`);
          this.resolvedPhoneNumbers.add(pnParts.user);
          this.retryAfter.delete(pnParts.user);
        }
      }
    }
  }

  summary() {
    return {
      filePath: this.filePath,
      phoneNumberCount: this.phoneNumbers.size,
      explicitJidCount: this.explicitJids.size,
      resolvedJidCount: this.resolvedJids.size,
      invalidLines: [...this.invalidLines]
    };
  }
}
