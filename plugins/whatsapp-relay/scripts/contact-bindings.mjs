import fs from "node:fs/promises";
import path from "node:path";

function emptyData() {
  return {
    version: 1,
    updatedAt: null,
    bindings: {}
  };
}

export function normalizePersonRef(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("personRef must be a non-empty string.");
  }

  const normalized = value
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!normalized) {
    throw new Error("personRef must include at least one letter or number.");
  }

  return normalized;
}

export class ContactBindingsStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = emptyData();
  }

  async load() {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      this.data = {
        ...emptyData(),
        ...parsed,
        bindings: parsed.bindings ?? {}
      };
      await fs.chmod(this.filePath, 0o600);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }

    return this.data;
  }

  get(personRef) {
    return this.data.bindings[normalizePersonRef(personRef)] ?? null;
  }

  list() {
    return Object.values(this.data.bindings).sort((left, right) =>
      left.personRef.localeCompare(right.personRef)
    );
  }

  async bind({ personRef, chatId, displayName, lookupName }) {
    if (typeof chatId !== "string" || !chatId.trim()) {
      throw new Error("chatId must be a non-empty string.");
    }

    const canonicalRef = normalizePersonRef(personRef);
    const binding = {
      personRef: canonicalRef,
      chatId: chatId.trim(),
      displayName: displayName?.trim() || null,
      lookupName: lookupName?.trim() || displayName?.trim() || null,
      verifiedAt: new Date().toISOString()
    };

    this.data.bindings[canonicalRef] = binding;
    await this.save();
    return binding;
  }

  async forget(personRef) {
    const canonicalRef = normalizePersonRef(personRef);
    const existed = Boolean(this.data.bindings[canonicalRef]);
    if (existed) {
      delete this.data.bindings[canonicalRef];
      await this.save();
    }
    return existed;
  }

  async save() {
    const directory = path.dirname(this.filePath);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);

    this.data.updatedAt = new Date().toISOString();
    const tempFile = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tempFile, JSON.stringify(this.data, null, 2), {
      mode: 0o600
    });
    await fs.chmod(tempFile, 0o600);
    await fs.rename(tempFile, this.filePath);
    await fs.chmod(this.filePath, 0o600);
  }
}
