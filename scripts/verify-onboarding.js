import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";
import { buildUpdatePage } from "./build-update-page.js";

const root = process.cwd(), extension = path.join(root, "extension");
const screenshots = path.join(root, "reports", "onboarding-review");
fs.mkdirSync(screenshots, { recursive: true });
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const state = { showReleaseNotes: true };
const locales = Object.fromEntries(fs.readdirSync(path.join(extension, "_locales")).map(language => {
  const catalog = JSON.parse(fs.readFileSync(path.join(extension, "_locales", language, "messages.json"), "utf8"));
  return [language, Object.fromEntries(Object.entries(catalog).map(([key, value]) => [key, value.message]))];
}));
buildUpdatePage();
const server = http.createServer(async (request, response) => {
  if (request.url?.startsWith("/updates/")) {
    const logo = request.url.split("?")[0] === "/updates/logo.svg";
    response.setHeader("Content-Type", logo ? "image/svg+xml" : "text/html");
    response.end(logo ? fs.readFileSync(path.join(root, "docs/updates/logo.svg")) :
      fs.readFileSync(path.join(root, "docs/updates/index.html"), "utf8").replace(/^---[\s\S]*?---\s*/, "").replace("{% include release-notes.html %}", fs.readFileSync(path.join(root, "docs/_includes/release-notes.html"), "utf8")));
    return;
  }
  if (request.url === "/preferences") {
    if (request.method === "POST") {
      let body = ""; for await (const chunk of request) body += chunk;
      Object.assign(state, JSON.parse(body));
    }
    response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify(state)); return;
  }
  const url = new URL(request.url, "http://localhost");
  const language = url.searchParams.get("lang") || "en";
  const file = path.resolve(extension, "." + url.pathname);
  if (!file.startsWith(extension + path.sep) || !fs.existsSync(file)) { response.writeHead(404).end(); return; }
  const content = fs.readFileSync(file);
  response.setHeader("Content-Type", { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" }[path.extname(file)] ?? "application/octet-stream");
  response.end(path.extname(file) === ".html" ? content.toString().replace("<head>", () => `<head><script>globalThis.chrome={i18n:{getUILanguage:()=>${JSON.stringify(Object.hasOwn(locales, language) ? language : "en")},getMessage:(key,values)=>{let result=(${JSON.stringify(locales[language] || locales.en)})[key]||key;for(const [index,value] of (Array.isArray(values)?values:values===undefined?[]:[values]).entries())result=result.replaceAll("$"+(index+1),value);return result}},runtime:{id:'fixture',getManifest:()=>({version:${JSON.stringify(version)}}),getURL:p=>p},action:{openPopup:async()=>{document.documentElement.dataset.panelOpened='true'}},storage:{local:{get:async()=>fetch('/preferences').then(r=>r.json()),set:async v=>{const response=await fetch('/preferences',{method:'POST',body:JSON.stringify(v)});if(!response.ok)throw Error('Storage error')}}}};</script>`) : content);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
if (process.argv.includes("--serve")) {
  console.log(`Live onboarding URL: ${origin}/welcome.html`);
  process.on("SIGINT", () => { server.closeAllConnections(); server.close(); process.exit(0); });
  await new Promise(() => {});
}
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.OPENCODE_TEST_BROWSER_EXECUTABLE || undefined, channel: process.env.OPENCODE_TEST_BROWSER_EXECUTABLE ? undefined : process.env.OPENCODE_TEST_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined) });
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] }), page = await context.newPage();
  for (const width of [1280, 360]) for (const theme of ["light", "dark"]) for (const view of ["welcome", "updated"]) {
    await page.setViewportSize({ width, height: 1000 }); await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.goto(`${origin}/welcome.html?view=${view}`); await page.getByRole("heading", { level: 1 }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    if (view === "welcome") {
      await page.getByRole("button", { name: locales.en.copyCommand }).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "npx -y opencode-chromium@latest setup --all");
      await page.getByRole("status").filter({ hasText: "Setup command copied." }).waitFor();
    }
    await page.getByRole("button", { name: locales.en.openPanel }).click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.panelOpened), "true");
    await page.screenshot({ path: path.join(screenshots, `${view}-${width}-${theme}.png`), fullPage: true });
  }
  const preference = page.getByRole("checkbox", { name: "Show release notes after updates" });
  await preference.uncheck(); await page.getByRole("status").filter({ hasText: "Update preference saved." }).waitFor();
  await page.reload(); assert.equal(await preference.isChecked(), false);
  await page.keyboard.press("Tab");
  assert.ok(await page.evaluate(() => document.activeElement?.matches(":focus-visible")));
  await page.route("**/preferences", route => route.abort(), { times: 1 });
  await page.goto(origin + "/welcome.html");
  await page.getByText(locales.en.welcomeReadFailure, { exact: false }).first().waitFor();
  assert.ok(await preference.isDisabled());
  await page.getByRole("button", { name: locales.en.retry }).click();
  await page.waitForFunction(() => !document.querySelector("input").disabled);
  assert.equal(await preference.isChecked(), false);
  await page.route("**/preferences", route => route.fulfill({ status: 503 }), { times: 1 });
  await preference.click();
  await page.getByRole("status").filter({ hasText: locales.en.welcomeSaveFailure }).waitFor();
  assert.equal(await preference.isChecked(), false);
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw Error("Clipboard unavailable"); };
    chrome.action.openPopup = async () => { throw Error("Panel unavailable"); };
  });
  await page.getByRole("button", { name: locales.en.copyCommand }).press("Enter");
  await page.getByRole("status").filter({ hasText: locales.en.welcomeCopyFailure }).waitFor();
  assert.equal(await page.evaluate(() => getSelection().toString()), "npx -y opencode-chromium@latest setup --all");
  await page.getByRole("button", { name: locales.en.openPanel }).press("Enter");
  await page.getByRole("status").filter({ hasText: locales.en.welcomeOpenFailure }).waitFor();
  await page.getByRole("link", { name: new RegExp(locales.en.readNotes) }).press("Enter");
  await page.getByRole("heading", { name: locales.en.welcomeUpdated }).waitFor();
  assert.equal(await page.getByRole("link", { name: locales.en.readNotes }).getAttribute("href"),
    `https://quindart-com.github.io/opencode-chromium/updates/#v${version}`);
  for (const [lang, messages] of Object.entries(locales)) for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const view of ["welcome", "updated"]) {
      await page.goto(`${origin}/welcome.html?view=${view}&lang=${lang}`);
      await page.getByRole("heading", { name: view === "welcome" ? messages.welcomeIntro : messages.welcomeUpdated }).waitFor();
      assert.equal(await page.locator("html").getAttribute("lang"), lang.replace("_", "-"));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      if (view === "updated") continue;
      const detail = page.getByRole("button", { name: messages.firefoxExtra });
      await detail.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("link", { name: messages.firefoxInstructions }).waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.tagName), "H1");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      if (lang === "en" || lang === "fr" && width === 320) await page.screenshot({ path: path.join(screenshots, `firefox-guide-${lang}-${width}.png`), fullPage: true });
      await page.getByRole("button", { name: messages.welcomeBack, exact: false }).press("Enter");
      assert.equal(await detail.evaluate(button => button === document.activeElement), true);
    }
  }
  for (const width of [1280, 360]) for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width, height: 1000 }); await page.emulateMedia({ colorScheme: theme });
    await page.goto(`${origin}/updates/#v${version}`);
    await page.getByRole("heading", { name: "What’s new in your browser tools." }).waitFor();
    assert.ok(await page.locator(`article[id="v${version}"]`).isVisible());
    for (const article of await page.locator("article").all()) assert.ok(await article.locator("li, p").count(), "Every release has notes or a full-notes link");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.getByRole("heading", { name: "Keep your tools in step." }).waitFor();
    await page.getByText("First time using automatic updates?").click();
    await page.screenshot({ path: path.join(screenshots, `hosted-updates-${width}-${theme}.png`), fullPage: true });
  }
  console.log(JSON.stringify({ ok: true, locales: Object.keys(locales), checks: ["narrow and desktop overflow", "light and dark themes", "clipboard", "panel action", "persisted update preference", "keyboard detail navigation and focus restoration", "hosted version anchors and update guidance"] }));
} finally { await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
