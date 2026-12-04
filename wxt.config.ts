import { readFileSync } from "node:fs";
import { defineConfig } from "wxt";

const firefox = process.argv.includes("firefox");
const popupImageAliases = new Map([
  ["images/harness/codex-light.png", "images/popup/codex.png"],
  ["images/icon48.png", "images/popup/logo.png"],
]);
export default defineConfig({
  srcDir: "extension-src",
  publicDir: "extension-src/public",
  outDir: firefox ? "extension-firefox" : "extension",
  manifestVersion: 3,
  outDirTemplate: "{{modeSuffix}}",
  modules: ["@wxt-dev/module-react"],
  hooks: {
    // Keep the translator-facing catalog flat and emit the browser's message format.
    "build:publicAssets": (_wxt, files) => {
      files.forEach((file, index) => {
        const destination = file.relativeDest.replaceAll("\\", "/");
        const alias = popupImageAliases.get(destination);
        if (alias) files.push({ ...file, relativeDest: alias });
        const locale = /^locales\/([a-z]{2}(?:_[A-Z]{2})?)\.json$/.exec(destination)?.[1];
        if (!locale || !("absoluteSrc" in file)) return;
        const messages = JSON.parse(readFileSync(file.absoluteSrc, "utf8")) as Record<string, string>;
        const catalog = Object.fromEntries(Object.entries(messages).map(([key, message]) => [key, { message }]));
        files[index] = { relativeDest: `_locales/${locale}/messages.json`, contents: JSON.stringify(catalog, null, 2) + "\n" };
      });
    },
  },
  manifest: {
    name: "__MSG_extensionName__",
    description: "__MSG_extensionDescription__",
    default_locale: "en",
    action: {
      default_title: "__MSG_extensionName__",
      default_icon: {
        "16": "images/icon16.png",
        "32": "images/icon32.png",
        "48": "images/icon48.png",
        "128": "images/icon128.png",
      },
    },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'none'; connect-src 'self'; font-src 'self'",
    },
    ...(firefox ? { incognito: "not_allowed", browser_specific_settings: { gecko: { id: "opencode-browser-plugin@quindart.com", strict_min_version: "140.0", data_collection_permissions: { required: ["websiteContent", "browsingActivity"], optional: ["technicalAndInteraction"] } } } } : {}),
    permissions: [
      "alarms",
      ...(firefox ? [] : ["debugger"]),
      "history",
      "nativeMessaging",
      "scripting",
      "storage",
      ...(firefox ? [] : ["tabGroups"]),
      "tabs",
    ],
    host_permissions: ["<all_urls>"],
    icons: {
      "16": "images/icon16.png",
      "32": "images/icon32.png",
      "48": "images/icon48.png",
      "128": "images/icon128.png",
    },
    web_accessible_resources: [
      {
        matches: ["<all_urls>"],
        resources: ["popup.html"],
      },
    ],
  },
});
