import { record } from "../shared/values.ts";
import type { ClientInstallOptions } from "./install.ts";
import { formatRuntimeStatus } from "./status-format.ts";

import path from "node:path";
import process from "node:process";
import { runtimeDirectory as runtimeDir } from "../control/state.ts";
import { readProfileRegistrations } from "../shared/profile-registry.ts";
import type { DecisionRoute } from "../shared/decision-catalog.ts";


async function runtimeBusy() {
  const { BrowserHostClient } = await import("../browser/client.ts");
  const profiles = [...readProfileRegistrations(), ...["development", "production"].flatMap(channel =>
    readProfileRegistrations(path.join(runtimeDir(), "state", channel, "profiles")))];
  for (const profile of profiles) {
    if (!profile.ipcPath) continue;
    const client = new BrowserHostClient({ ipcPath: profile.ipcPath, timeoutMs: 1000 });
    try {
      const activity = record(await client.request("runtime.activity", {}));
      if (Number(activity.clients) > 0 || Number(activity.pending) > 0) return true;
    } catch {
      try { process.kill(profile.hostPid ?? process.pid, 0); return true; } catch { /* stale registration */ }
    } finally { client.close(); }
  }
  return false;
}

function valueAfter(argv: string[], flag: string) {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

function has(argv: string[], flag: string) {
  return argv.includes(flag);
}

async function runProviderCommand(argv: string[]) {
  const usage = "providers status | configure --provider off|jev|openai-decisions [--route typesafe|openrouter|openai] [--model MODEL] [--image-model MODEL] [--share-text] [--share-images] [--key-env NAME]";
  if (has(argv, "--help") || has(argv, "-h")) return { usage };
  const { configureProvider,providerStatus } = await import("../../native-host/src/decisions/settings.js");
  if (argv[0] === "status" || argv.length === 0) return providerStatus();
  if (argv[0] !== "configure") throw new Error(`Usage: ${usage}`);
  const { decisionServices } = await import("../shared/decision-catalog.ts");
  const provider = valueAfter(argv, "--provider") ?? "off";
  const route = valueAfter(argv, "--route") ?? (provider === "openai-decisions" ? "openrouter" : "typesafe");
  const settings = configureProvider({ provider, route,
    keyEnv: valueAfter(argv, "--key-env") ?? decisionServices[route as DecisionRoute]?.keyEnv,
    textModel: valueAfter(argv, "--model"), imageModelOverride: valueAfter(argv, "--image-model"),
    shareText: has(argv, "--share-text"), shareImages: has(argv, "--share-images") });
  return { ...settings, ...providerStatus() };
}

export async function dispatchCommand(argv = process.argv.slice(2)) {
  const [command = "doctor", ...rest] = argv;
  if (command === "diagnostics" && rest[0] === "summary") {
    const { summarizeLocalDiagnostics } = await import("../telemetry/local.ts");
    console.log(JSON.stringify(await summarizeLocalDiagnostics(), null, 2)); return;
  }
  if (command === "diagnostics" && rest.length === 1 && ["on", "off", "status"].includes(rest[0] ?? "")) {
    const { setTelemetryPreference,telemetryPreference } = await import("../telemetry/settings.ts");
    const { enabled } = rest[0] === "status" ? telemetryPreference() : setTelemetryPreference(rest[0] === "on");
    console.log(JSON.stringify({ enabled, scope: "runtime" }, null, 2)); return;
  }
  if (command === "harness" && rest[0] === "reconnect") {
    const { reconnectHarness } = await import("../management/harness-reconnect.ts");
    console.log(JSON.stringify(await reconnectHarness(rest[1], runtimeDir()), null, 2)); return;
  }
  if (command === "updates" && rest[0] === "install") {
    const { installPublishedUpdate } = await import("../management/manual-update.ts");
    const result = await installPublishedUpdate(runtimeDir(), { approvedMajor: has(rest, "--approve-major") });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "dev-extension") {
    if (has(rest, "--help")) { console.log("Build and refresh the stable unpacked extension without changing the production runtime:\n  opencode-chromium dev-extension --source <checkout> [--output <existing-extension-directory>] [--dry-run]\nReload the unpacked extension at the returned extensionPath after the build."); return; }
    const { publishDevelopmentExtension } = await import("../management/development-extension.ts");
    console.log(JSON.stringify(await publishDevelopmentExtension({ root: valueAfter(rest, "--source") ?? process.cwd(), dir: runtimeDir(), output: valueAfter(rest, "--output"), dryRun: has(rest, "--dry-run") }), null, 2));
    return;
  }
  if (command === "link" || command === "sync") {
    const dir = runtimeDir();
    const { activateChannel, readActivation } = await import("../management/channels.ts");
    const { packageRoot } = await import("./config.ts");
    const activation = readActivation(dir);
    if (command === "sync" && !activation?.followBranch) {
      const { developmentExtensionSource,publishDevelopmentExtension } = await import("../management/development-extension.ts");
      const source = developmentExtensionSource(dir);
      if (source && path.resolve(source) === path.resolve(packageRoot())) {
        const result = await publishDevelopmentExtension({ root: source, dir, dryRun: has(rest, "--dry-run") });
        if (!has(rest, "--quiet")) console.log(JSON.stringify(result, null, 2));
        return;
      }
    }
    const { linkClientSurfaces,linkRuntime,syncRuntime,writeLaunchers } = await import("./runtime-link.ts");
    if (command === "link" && has(rest, "--follow-branch") || command === "sync" && activation?.followBranch) {
      const root = packageRoot();
      if (command === "sync" && has(rest, "--if-linked") && activation?.sourceRoot !== root) return;
      const result = await activateChannel({ root, dir, dryRun: has(rest, "--dry-run"), isBusy: runtimeBusy });
      if (result.activated) writeLaunchers(root, dir);
      if (!has(rest, "--quiet")) console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (command === "link") {
      const dryRun = has(rest, "--dry-run");
      const result = linkRuntime({ dryRun });
      const clients = dryRun ? { results: [] } : linkClientSurfaces({ dir: result.dir });
      // Config bodies are large; report what changed, not the file contents.
      const changedClients = clients.results.map(value => { const { before: _before, after: _after, ...entry } = record(value); return entry; });
      console.log(JSON.stringify({ ok: true, ...result, clients: changedClients }, null, 2));
    } else {
      const quiet = has(rest, "--quiet");
      const result = syncRuntime({ quiet, ifLinked: has(rest, "--if-linked") });
      if (!quiet) console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    }
    return;
  }
  if (command === "updates") {
    const { createRuntimeUpdater } = await import("../control/update.ts");
    const updater = createRuntimeUpdater({ dir: runtimeDir() });
    if (![undefined, "status", "on", "off"].includes(rest[0])) throw new Error("Use updates status, updates on, or updates off");
    console.log(JSON.stringify(rest[0] !== undefined && ["on", "off"].includes(rest[0]) ? await updater.configure(rest[0] === "on") : updater.status(), null, 2));
    return;
  }
  if (command === "providers") {
    console.log(JSON.stringify(await runProviderCommand(rest), null, 2));
    return;
  }
  if (command === "firefox") { const { runFirefoxCommand } = await import("./firefox.ts"); console.log(JSON.stringify(await runFirefoxCommand(rest), null, 2)); return; }
  if (command === "ladybird") { const { runLadybirdCommand } = await import("./ladybird.ts"); console.log(JSON.stringify(await runLadybirdCommand(rest), null, 2)); return; }
  if (["setup", "manage", "update"].includes(command) || command === "uninstall" && !has(rest, "--client")) {
    if (has(rest, "--help") || has(rest, "-h")) {
      console.log("Connect your browser to agent apps:\n  opencode-chromium setup --all\n  opencode-chromium setup --targets codex,opencode\n  opencode-chromium setup --all --dry-run --json\n\nOptions:\n  --all           Connect all detected, supported apps\n  --targets       Choose apps: codex,opencode,claude-code,claude-desktop,dsh\n  --config        Override a file: harness-id=/absolute/path\n  --dry-run       Preview changes without writing files\n  --json          Print a machine-readable result\n  --production    Switch from a linked development runtime to this release\n  --restart       Gracefully restart selected desktop apps\n  --no-auto-update  Disable managed runtime updates\n  --auto-update     Enable managed runtime updates\n\nUpdate controls: opencode-chromium updates <status|on|off>");
      return;
    }
    const { formatSetupResult,manageSetup } = await import("../management/setup.ts");
    const result = await manageSetup(rest, command === "uninstall");
    console.log(has(rest, "--json") ? JSON.stringify(result, null, 2) : formatSetupResult(result));
    return;
  }
  if (command === "mcp") return (await import("../adapters/mcp/server.ts")).main(rest);
  if (command === "memory" || command === "history") return (await import("./memory.ts")).runMemoryCommand(rest);

  if (command === "doctor") {
    if (has(rest, "--connection-only")) {
      const result = await (await import("./connection-doctor.ts")).connectionDoctor({ profileId: valueAfter(rest, "--profile"), repairRuntime: has(rest, "--repair-runtime") });
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    const result = await (await import("./doctor.ts")).runDoctor({ json: has(rest, "--json"), repairRuntime: has(rest, "--repair-runtime") });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "verify") {
    console.log(JSON.stringify(await (await import("./verify.ts")).verify(), null, 2));
    return;
  }
  if (command === "status") {
    const { runtimeStatus } = await import("./runtime-link.ts");
    const status = runtimeStatus();
    if (has(rest, "--json")) console.log(JSON.stringify(status, null, 2));
    else console.log(formatRuntimeStatus(status));
    return;
  }
  if (["install", "configure", "uninstall"].includes(command)) {
    const client = valueAfter(rest, "--client");
    if (!client) throw new Error(`${command} requires --client opencode|opencode-mcp|codex|skills`);
    const { installClient,SUPPORTED_CLIENTS,uninstallClient } = await import("./install.ts");
    if (!SUPPORTED_CLIENTS.includes(client)) throw new Error("Unsupported client");
    const options: ClientInstallOptions = { client: client as ClientInstallOptions["client"], config: valueAfter(rest, "--config"), dryRun: has(rest, "--dry-run"), serverPath: valueAfter(rest, "--server") };
    const result = command === "install" || command === "configure" ? installClient(options) : uninstallClient(options);
    const { before: _before, after: _after, ...publicResult } = record(result);
    const changedFiles = "changedFiles" in result ? result.changedFiles : result.changed ? [result.filePath] : [];
    console.log(JSON.stringify({ ok: true, ...publicResult, changedFiles }, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}
