import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { disposableDirectory } from "../benchmarks/browser/browser.mjs";
import { PRODUCT } from "../src/shared/product.ts";

const extensionId = "hdljmmpfnhojebplbbgdgejoobmjcbml";
assert.ok(process.platform === "linux" && process.env.RUNNER_ENVIRONMENT === "github-hosted", "Run the signed store check on an ephemeral GitHub-hosted Linux runner.");
const tarball = path.resolve(process.argv[2]);
const reportPath = path.resolve("reports/signed-chrome-store.json");
const { dir, env, remove } = disposableDirectory();
const runtime = env.OPENCODE_BROWSER_RUNTIME_DIR;
const profile = path.join(env.XDG_CONFIG_HOME, "google-chrome");
const installDir = path.join(dir, "consumer");
const root = path.join(installDir, "node_modules", PRODUCT.packageName);
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const report = { browser: execFileSync("google-chrome", ["--version"], { encoding: "utf8" }).trim(), extensionId, runs: [] };
let browser, closed, stderr = "";

function receipt(version) {
  const base = path.join(profile, "Default", "Extensions", extensionId);
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const extension = path.join(base, entry.name);
    if (json(path.join(extension, "manifest.json")).version !== version) continue;
    const bytes = fs.readFileSync(path.join(extension, "_metadata", "verified_contents.json"));
    const matches = JSON.parse(bytes).some(({ signed_content: signature }) => {
      const content = JSON.parse(Buffer.from(signature.payload, "base64url"));
      return signature.signatures.length > 0 && content.item_id === extensionId && content.item_version === version;
    });
    assert.ok(matches, "The store receipt must identify the registered extension and version.");
    return createHash("sha256").update(bytes).digest("hex");
  }
  throw Error("The registered version was missing from the store-installed extension directory.");
}

async function stopBrowser() {
  if (!browser || browser.exitCode !== null || browser.signalCode !== null) return;
  browser.kill("SIGTERM");
  const force = setTimeout(() => browser.kill("SIGKILL"), 8000);
  try { await closed; } finally { clearTimeout(force); }
}

try {
  fs.mkdirSync(installDir);
  fs.writeFileSync(path.join(installDir, "package.json"), JSON.stringify({ name: "signed-chrome-consumer", private: true }));
  execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts", tarball], { cwd: installDir, stdio: "inherit" });
  const { writeLaunchers, writeRuntimeManifest } = await import(pathToFileURL(path.join(root, "dist/cli/runtime-link.js")));
  const { readProfileRegistrations } = await import(pathToFileURL(path.join(root, "dist/shared/profile-registry.js")));
  const { queryRuntimeActivity } = await import(pathToFileURL(path.join(root, "dist/control/update.js")));
  writeRuntimeManifest(root, runtime);
  const { wrapper } = writeLaunchers(root, runtime);
  const manifests = path.join(profile, "NativeMessagingHosts");
  fs.mkdirSync(manifests, { recursive: true });
  fs.writeFileSync(path.join(manifests, PRODUCT.nativeHost + ".json"), JSON.stringify({
    name: PRODUCT.nativeHost, description: "Signed Chrome release acceptance", type: "stdio", path: wrapper,
    allowed_origins: ["chrome-extension://" + extensionId + "/"],
  }));
  const version = json(path.join(root, "package.json")).version;
  let previousConnection;
  for (const round of ["install", "restart"]) {
    // Start normal Stable Chrome. Only Chrome's managed store policy installs the extension.
    browser = spawn("google-chrome", ["--user-data-dir=" + profile, "--profile-directory=Default", "--no-first-run", "--no-default-browser-check", "about:blank"], { env, stdio: ["ignore", "ignore", "pipe"] });
    browser.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
    closed = new Promise(resolve => browser.once("close", resolve));
    let registration;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline && browser.exitCode === null && browser.signalCode === null) {
      const found = readProfileRegistrations(env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR)
        .find(item => item.extensionId === extensionId && item.connectionId !== previousConnection);
      if (found && (await queryRuntimeActivity(found))?.nativeHostVersion === version) { registration = found; break; }
      await delay(350);
    }
    assert.ok(registration, "The signed store extension did not connect to the packaged worker. Chrome reported " + stderr);
    previousConnection = registration.connectionId;
    const receiptSha256 = receipt(registration.extensionVersion);
    const args = [path.resolve("scripts/verify-installed-profile.mjs"), "--runtime", runtime, "--tarball", tarball, "--browser", registration.browserName, "--profile", registration.profileId, "--mcp-only"];
    if (registration.extensionVersion === "2.0.5") args.push("--expect-legacy-claim-denial");
    let acceptance;
    try { acceptance = JSON.parse((await promisify(execFile)(process.execPath, args, { env, timeout: 150000 })).stdout); }
    catch (error) { throw Error("Packaged MCP acceptance failed. " + (error.stdout || error.message)); }
    assert.ok(acceptance.ok);
    report.runs.push({ round, receiptSha256, acceptance });
    await stopBrowser();
  }
  assert.equal(report.runs[0].receiptSha256, report.runs[1].receiptSha256, "The same signed extension must persist across a browser restart.");
  report.ok = true;
} finally {
  await stopBrowser();
  remove();
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
}
