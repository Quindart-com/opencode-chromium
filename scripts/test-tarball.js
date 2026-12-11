#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { npmCliFile, npmNode } from "../dist/control/npm-client.js";
import { validateRelease } from "../dist/control/update.js";
import { validVersion, compareVersions } from "../dist/shared/semver.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const tarballName = `${packageJson.name.replace(/^@/, "").replaceAll("/", "-")}-${packageJson.version}.tgz`;
const tarball = path.resolve(process.argv[2] ?? path.join(root, tarballName));
if (!fs.existsSync(tarball)) throw new Error(`Tarball not found: ${tarball}`);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-chromium-package-"));
try {
  fs.writeFileSync(path.join(temp, "package.json"), JSON.stringify({ name: "release-consumer", private: true, type: "module" }));
  const npm = (args, stdio) => execFileSync(npmNode(), [npmCliFile(), ...args], { cwd: temp, encoding: "utf8", windowsHide: true, stdio });
  const entries = execFileSync("tar", ["-tzf", path.basename(tarball)], { cwd: path.dirname(tarball), encoding: "utf8" }).split(/\r?\n/);
  for (const dir of ["src", "native-host/src", "scripts", "reports", "node_modules", "docs/images/extension"]) {
    if (entries.some(entry => entry === `package/${dir}` || entry.startsWith(`package/${dir}/`))) throw new Error(`Tarball contains excluded directory: ${dir}`);
  }
  if (entries.some(entry => /^(package\/(?:native-host\/)?dist\/).*\.js\.map$/.test(entry))) throw new Error("Tarball contains backend source maps");
  npm(["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=true", tarball], "inherit");
  const packageRoot = path.join(temp, "node_modules", packageJson.name);
  validateRelease(packageRoot, packageJson.version);
  const lock = JSON.parse(fs.readFileSync(path.join(temp, "package-lock.json"), "utf8"));
  if (lock.packages["node_modules/webdriver-bidi-protocol"]) throw new Error("The Firefox build-time protocol types were installed in production");
  const integrity = "sha512-" + createHash("sha512").update(fs.readFileSync(tarball)).digest("base64");
  if (lock.packages[`node_modules/${packageJson.name}`]?.integrity !== integrity) throw new Error("Installed package integrity mismatch");
  npm(["ls", "zod", "--all", "--omit=dev"], "inherit");
  const zod = Object.entries(lock.packages)
    .filter(([key]) => /(?:^|\/)node_modules\/zod$/.test(key))
    .map(([location, { version }]) => ({ location, version }));
  if (!zod.length || zod.some(({ version }) => !validVersion(version) || version.includes("-") || compareVersions(version, "4.6.6") < 0)) {
    throw new Error(`Consumer tree contains missing, affected, or unverified Zod: ${JSON.stringify(zod)}`);
  }
  for (const relative of ["dist/core/index.js", "dist/adapters/mcp/server.js", "dist/adapters/opencode/index.js", "dist/cli/index.js"]) {
    if (!fs.existsSync(path.join(packageRoot, relative))) throw new Error(`Tarball is missing ${relative}`);
  }
  for (const relative of ["native-host/dist/runtime.js", "extension/manifest.json", "extension-firefox/manifest.json", "skills/opencode-browser-plugin/SKILL.md", "dist/adapters/sdk/index.d.ts", ".codex-plugin/plugin.json", ".mcp.json", ".agents/plugins/marketplace.json", "assets/logo.svg"]) {
    if (!fs.existsSync(path.join(packageRoot, relative))) throw new Error(`Tarball is missing ${relative}`);
  }
  const extensions = Object.fromEntries(["extension", "extension-firefox"].map(directory => {
    const { version } = JSON.parse(fs.readFileSync(path.join(packageRoot, directory, "manifest.json"), "utf8"));
    if (version !== packageJson.version) throw new Error(`${directory} version mismatch: ${version}`);
    return [directory, version];
  }));
  const version = execFileSync("node", ["dist/cli/index.js", "version"], { cwd: packageRoot, encoding: "utf8", timeout: 15000, windowsHide: true });
  if (JSON.parse(version).version !== packageJson.version) throw new Error("Installed CLI version mismatch");
  const codexHome = path.join(temp, "codex"), config = path.join(codexHome, "config.toml"), runtime = path.join(temp, "runtime");
  const registryEnv = { ...process.env, OPENCODE_BROWSER_RUNTIME_DIR: runtime };
  const firefox = JSON.parse(execFileSync("node", ["dist/cli/index.js", "firefox", "status", "--profile", "tarball-fixture"], {
    cwd: packageRoot, env: registryEnv, encoding: "utf8", timeout: 15000, windowsHide: true,
  }));
  if (firefox.profileId !== "tarball-fixture" || firefox.configured !== false) throw new Error("Installed Firefox command could not load its backend");
  delete registryEnv.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN;
  execFileSync("node", ["--input-type=module", "-e", `
    import { configuredRegistryOrigin, siteEnabled } from "./dist/site-registry/client.js";
    if (configuredRegistryOrigin() !== "https://fabulous-rooster-260.convex.site")
      throw new Error("Fresh installs must use the production site registry");
    if (siteEnabled("fresh-install")) throw new Error("Fresh installs must require consent for shared reads");
  `], { cwd: packageRoot, env: registryEnv, stdio: "pipe", timeout: 15000, windowsHide: true });
  const telemetryEnv = { ...process.env, OPENCODE_BROWSER_RUNTIME_DIR: runtime };
  for (const key of ["OPENCODE_BROWSER_TELEMETRY_URL", "OPENCODE_BROWSER_TELEMETRY", "DO_NOT_TRACK"]) delete telemetryEnv[key];
  execFileSync("node", ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createTelemetry } from "./native-host/dist/telemetry/index.js";
    const uploads = [];
    const makeClient = () => createTelemetry({
      environment: () => ({ browserName: "Chromium", browserVersion: "142" }),
      allowed: async () => true,
      fetcher: async (url, request) => {
        uploads.push({ url, payload: JSON.parse(request.body) });
        return new Response(null, { status: 204 });
      },
    });
    const sample = { tool: "browser_observe", operation: "observe", outcome: "success", error_code: "NONE",
      duration_bucket: "lt_100ms", adapter: "mcp", release: "0.0.99", recovery: "none", replay: "none", retry_count: 0 };
    const client = makeClient();
    assert.deepEqual(client.status(), { enabled: true, configured: true, environmentDisabled: false });
    client.record(sample);
    await client.close();
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].url, "https://oc.quindart.com/_oc/diagnostics/v1");
    assert.equal(uploads[0].payload.events[0].client.__zarazTrack, "opencode_tool_outcome");
    process.env.OPENCODE_BROWSER_TELEMETRY_URL = "";
    const disabled = makeClient();
    assert.equal(disabled.status().configured, false);
    disabled.record(sample);
    await disabled.close();
    assert.equal(uploads.length, 1);
  `], { cwd: packageRoot, env: telemetryEnv, stdio: "pipe", timeout: 15000, windowsHide: true });
  fs.mkdirSync(codexHome, { recursive: true });
  const before = '# retained preference\nmodel = "chosen"\n[mcp_servers.other]\ncommand = "keep"\n';
  fs.writeFileSync(config, before);
  const setup = JSON.parse(execFileSync("node", ["dist/cli/index.js", "setup", "--targets", "codex", "--config", "codex=" + config, "--dry-run", "--json"], {
    cwd: packageRoot, encoding: "utf8", timeout: 30000, windowsHide: true,
    env: { ...process.env, CODEX_HOME: codexHome, OPENCODE_BROWSER_RUNTIME_DIR: runtime },
  }));
  if (!setup.ok || !setup.dryRun || setup.targets?.join(",") !== "codex") throw new Error("Installed targeted setup did not preview Codex configuration");
  if (fs.readFileSync(config, "utf8") !== before || fs.existsSync(runtime)) throw new Error("Installed setup dry run changed user files");
  const verification = JSON.parse(execFileSync("node", ["dist/cli/index.js", "verify"], {
    cwd: packageRoot, encoding: "utf8", timeout: 15000, windowsHide: true,
    env: { ...process.env, OPENCODE_BROWSER_RUNTIME_DIR: runtime, OPENCODE_BROWSER_PROFILE_REGISTRY_DIR: path.join(temp, "profiles"),
      OPENCODE_BROWSER_MEMORY: "0", OPENCODE_BROWSER_SKIP_RECOVERY: "1" },
  }));
  if (verification.tools?.join(",") !== "browser_run,browser_observe,browser_session,browser_finalize" || !verification.verified?.includes("opencode")) {
    throw new Error("Installed verify did not confirm the OpenCode tool catalog");
  }
  execFileSync("node", ["--input-type=module", "-e", "await import('opencode-chromium/sdk'); await import('opencode-chromium/core'); await import('opencode-chromium/browser');"], { cwd: packageRoot, stdio: "pipe", timeout: 15000, windowsHide: true });
  const consumer = path.join(temp, "consumer.ts");
  fs.writeFileSync(consumer, [
    'import { createBrowserAgent } from "opencode-chromium/sdk";',
    'import { createAgentBrowserRuntime } from "opencode-chromium/core";',
    'import { parseKeyPress, keyDispatchEvents } from "opencode-chromium/browser";',
    'type IsAny<T> = 0 extends (1 & T) ? true : false;',
    'const event = keyDispatchEvents(parseKeyPress("Control+A"))[0]!;',
    'const eventType: string = event.type;',
    'const eventIsTyped: false = null as unknown as IsAny<typeof event>;',
    'const agent = createBrowserAgent();',
    'const call = agent.call("browser_session", { action: "open" });',
    'const frameCall = agent.call("browser_run", { steps: [{ action: "press", key: "Enter", target: { frameId: "owned-frame", selector: "#choose" } }] });',
    'const resultIsTyped: false = null as unknown as IsAny<Awaited<typeof call>>;',
    'const runtime = createAgentBrowserRuntime();',
    '// @ts-expect-error Unknown actions must fail static validation.',
    'runtime.run({ steps: [{ action: "unknown-action" }] });',
  ].join("\n"));
  execFileSync("node", [path.join(root, "node_modules/typescript/lib/tsc.js"), "--noEmit", "--strict", "--skipLibCheck", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", "--types", "node", "--typeRoots", path.join(root, "node_modules/@types"), consumer], { cwd: packageRoot, stdio: "pipe", timeout: 30000, windowsHide: true });
  console.log(JSON.stringify({ ok: true, tarball: path.basename(tarball), integrity, extensions, zod, types: "consumer passed" }, null, 2));
} finally {
  if (path.dirname(path.resolve(temp)) !== path.resolve(os.tmpdir())) throw new Error("Package test cleanup escaped its temporary directory");
  fs.rmSync(temp, { recursive: true, force: true });
}
