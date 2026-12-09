import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ContactBindingsStore,
  normalizePersonRef
} from "./contact-bindings.mjs";

test("normalizePersonRef creates stable semantic ids", () => {
  assert.equal(normalizePersonRef(" Usuário Exemplo "), "usuario-exemplo");
  assert.equal(normalizePersonRef("Equipe / Workshops"), "equipe-workshops");
  assert.throws(() => normalizePersonRef(" -- "), /letter or number/);
});

test("ContactBindingsStore persists, overwrites, and forgets bindings privately", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "whatsapp-bindings-"));
  const filePath = path.join(directory, "contact-bindings.json");
  const store = new ContactBindingsStore(filePath);

  await store.load();
  assert.equal(store.get("usuario-exemplo"), null);

  await store.bind({
    personRef: "Usuário Exemplo",
    chatId: "first@s.whatsapp.net",
    displayName: "Usuario Exemplo"
  });

  const reloaded = new ContactBindingsStore(filePath);
  await reloaded.load();
  assert.equal(reloaded.get("usuario-exemplo").chatId, "first@s.whatsapp.net");

  await reloaded.bind({
    personRef: "usuario-exemplo",
    chatId: "second@s.whatsapp.net",
    displayName: "Usuario Exemplo"
  });
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.get("usuario-exemplo").chatId, "second@s.whatsapp.net");

  if (process.platform !== "win32") {
    const mode = (await fs.stat(filePath)).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  assert.equal(await reloaded.forget("Usuário Exemplo"), true);
  assert.equal(await reloaded.forget("Usuário Exemplo"), false);
  assert.equal(reloaded.get("usuario-exemplo"), null);
});
