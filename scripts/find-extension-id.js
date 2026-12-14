#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BROWSERS, chromiumExtensionPreferences, matchesExtensionIdentity } from "../src/cli/browsers.ts";

const browser = process.argv[2] ?? "brave";
const platform = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
const definition = BROWSERS[browser];
const parts = definition?.engine === "gecko" ? null : definition?.userDataDir?.[platform];
const home = platform === "win32" ? path.join(os.homedir(), "AppData", "Local") : os.homedir();
const root = process.argv[3] ?? (parts && path.join(home, ...parts));

if (!root) {
  console.error(`Unknown browser: ${browser}`);
  process.exit(1);
}

if (!fs.existsSync(root)) {
  console.log(JSON.stringify([], null, 2));
  process.exit(0);
}

const results = [];
for (const { profile, preferencesFile, settings } of chromiumExtensionPreferences(root)) {
  for (const [id, extension] of Object.entries(settings)) {
    const name = extension?.manifest?.name ?? "";
    const extensionPath = extension?.path ?? "";
    if (!matchesExtensionIdentity(name, extensionPath)) continue;

    results.push({
      browser,
      profile,
      preferencesFile,
      id,
      name,
      path: extensionPath,
      enabled: extension.state !== 0,
      location: extension.location ?? null,
    });
  }
}

console.log(JSON.stringify(results, null, 2));
