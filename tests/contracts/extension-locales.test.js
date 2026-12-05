import { expect, test } from "bun:test";
import fs from "node:fs";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { join } from "node:path";
import os from "node:os";
import { extensionDisplayName } from "../../scripts/extension-identity.js";

const root = join(import.meta.dir, "../../extension-src/public/locales");
const locales = ["en", "es", "fr", "pt_BR", "ru", "zh_CN"];
const readCatalog = (locale) => JSON.parse(readFileSync(join(root, locale + ".json"), "utf8"));
const placeholders = (message) => (message.match(/\$[1-9]/g) ?? []).sort();

test("locales have the same messages and substitutions as English", () => {
  expect(readdirSync(root).sort()).toEqual(locales.map(locale => locale + ".json").sort());
  const source = readCatalog("en");
  for (const locale of locales) {
    const catalog = readCatalog(locale);
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(source).sort());
    for (const key of Object.keys(source)) {
      expect(typeof catalog[key]).toBe("string");
      expect(catalog[key].trim()).not.toBe("");
      expect(placeholders(catalog[key])).toEqual(placeholders(source[key]));
    }
    expect(catalog.extensionDescription.length).toBeLessThanOrEqual(132);
  }
});

test("localized release identity resolves the canonical English name and rejects missing or changed catalogs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "extension-identity-"));
  const manifest = { name: "__MSG_extensionName__", default_locale: "en" };
  try {
    fs.mkdirSync(path.join(root, "_locales/en"), { recursive: true });
    const file = path.join(root, "_locales/en/messages.json");
    expect(extensionDisplayName(manifest, root)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ extensionName: { message: "opencode-chromium" } }));
    expect(extensionDisplayName(manifest, root)).toBe("opencode-chromium");
    fs.writeFileSync(file, JSON.stringify({ extensionName: { message: "different" } }));
    expect(extensionDisplayName(manifest, root)).not.toBe("opencode-chromium");
    expect(extensionDisplayName({ ...manifest, default_locale: "../other" }, root)).toBeNull();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
