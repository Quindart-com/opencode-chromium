import fs from "node:fs";
import path from "node:path";
import { CODEX_MARKETPLACE_UPDATE } from "../cli/codex-marketplace.ts";
import { packageRoot } from "../cli/config.ts";
import { applyRegistryChanges,planNativeHosts,runtimeDir } from "../cli/native-host.ts";
import { launcherSource,opencodeV2Launcher } from "../cli/runtime-link.ts";
import { parseRuntimeActivation,withRuntimeLock } from "../control/state.ts";
import { globalInstall,npmCliFile } from "../control/npm-client.ts";
import { packagedRuntime } from "../control/update.ts";
import { PLUGIN_VERSION } from "../core/versions.ts";
import { PRODUCT } from "../shared/product.ts";
import { harnessTargets } from "../shared/harnesses.ts";
import { samePath } from "../shared/node-files.ts";
import { chooseNodeRuntime } from "../shared/node-runtime.ts";
import { desiredRuntime,selectDesiredRuntime,type RuntimeRelease } from "../shared/runtime-config.ts";
import { telemetryError,type TelemetrySample } from "../shared/telemetry-schema.ts";
import { record } from "../shared/values.ts";
import { stageSetup } from "../telemetry/funnel.ts";
import { managedConfiguration,nativeCodexPluginEnabled,type HarnessId } from "./configuration.js";
import { detectHarnesses,harnessServerPath,planHarness,type Harness } from "./harnesses.js";
import { refreshBrowserMarketplace } from "./marketplace.ts";
import { selectHarnesses } from "./menu.js";
import { offerRestart } from "./restart.js";
import { planSkills } from "./skills.js";
import { ensureManagedRelease,supervisorFiles } from "./supervisor.ts";
import { applyTransaction,type FileChange } from "./transaction.js";

interface SetupEnvironment {
  home?: string;
  dir?: string;
  root?: string;
  rows?: Harness[];
  planHosts?: typeof planNativeHosts;
  registerHosts?: typeof applyRegistryChanges;
  nodeRuntime?: typeof chooseNodeRuntime;
  restart?: typeof offerRestart;
  recordMilestone?: boolean;
}

export async function manageSetup(argv: string[], remove = false, environment: SetupEnvironment = {}) {
  if (argv.includes("--auto-update") && argv.includes("--no-auto-update")) throw new Error("Choose --auto-update or --no-auto-update");
  const dir = environment.dir ?? runtimeDir();
  const rows = (environment.rows ?? detectHarnesses(environment.home, { dir })).map(row => ({ ...row }));
  const configOverrides = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] !== "--config") continue;
    const override = argv[++index];
    const delimiter = override?.indexOf("=") ?? -1;
    const row = rows.find(row => row.id === override?.slice(0, delimiter));
    if (!row || delimiter < 1 || !override?.slice(delimiter + 1)) throw new Error("Use --config harness-id=/absolute/config/path");
    configOverrides.add(row.id);
    row.configPath = path.resolve(override.slice(delimiter + 1));
    if (fs.existsSync(row.configPath)) {
      row.detected = true;
      const current = fs.readFileSync(row.configPath, "utf8");
      row.managed = managedConfiguration(current, row.id, harnessServerPath(dir, row.id));
    } else row.managed = false;
  }
  const all = argv.includes("--all"), managedOnly = argv.includes("--managed-only"), targeted = argv.includes("--targets");
  if ([all, managedOnly, targeted].filter(Boolean).length > 1) throw new Error("Choose one of --all, --managed-only, or --targets");
  const targetValue = argv[argv.indexOf("--targets") + 1];
  if (targeted && (!targetValue || targetValue.startsWith("--") || !targetValue.split(",").every(id => id.trim()))) {
    throw new Error(`Use --targets ${harnessTargets.join(",")}, or --all for detected apps`);
  }
  const eligible = rows.filter(row => row.supported && (row.managed || !remove && (row.installed === true || configOverrides.has(row.id))));
  const explicit = all || managedOnly ? eligible.filter(row => !managedOnly || row.managed).map(row => row.id) :
    targeted ? [...new Set(targetValue!.split(",").map(id => id.trim()))] : undefined;
  if (argv.includes("--json") && !explicit) return { ok: true, applied: false, harnesses: rows, runtimeDir: dir };
  const selected = explicit ?? await selectHarnesses(rows, eligible);
  if (!selected.length && !all && !managedOnly) return { ok: true, applied: false, harnesses: rows };
  for (const id of selected) if (!rows.some(row => row.id === id)) throw new Error(`Unknown harness: ${id}`);
  let succeeded = false;
  let stage: NonNullable<TelemetrySample["setup_stage"]> = "runtime";
  let failure: Pick<TelemetrySample, "setup_stage" | "error_code"> | undefined;
  try {
    const result = await applySetup(argv, remove, environment, dir, rows, selected, explicit, value => { stage = value; });
    succeeded = true;
    return result;
  } catch (error) {
    const code = telemetryError(record(error).code ?? record(record(error).cause).code);
    failure = { setup_stage: stage, error_code: code === "OTHER" ? "SETUP_FAILED" : code };
    throw error;
  } finally {
    if (!remove && !argv.includes("--dry-run") && environment.recordMilestone !== false) {
      try { await stageSetup(path.join(dir, "diagnostics"), PLUGIN_VERSION, selected, succeeded, failure); }
      catch { /* Diagnostics cannot change the setup outcome. */ }
    }
  }
}

async function applySetup(argv: string[], remove: boolean, environment: SetupEnvironment, dir: string, rows: Harness[], selected: string[],
  explicit: string[] | undefined, stage: (value: NonNullable<TelemetrySample["setup_stage"]>) => void) {
  const root = environment.root ?? packageRoot();
  const pkg = record(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as unknown);
  if (!remove && !fs.existsSync(path.join(root, "dist", "build-manifest.json"))) throw new Error("Build the runtime before setup: bun run build");
  const changes: FileChange[] = [];
  const dryRun = argv.includes("--dry-run");
  const interpreter = remove ? undefined : (environment.nodeRuntime ?? chooseNodeRuntime)(dir, dryRun);
  stage("harness_config");
  for (const row of rows) {
    if (selected.includes(row.id)) changes.push(planHarness(row, dir, remove ? "uninstall" : "install", interpreter));
    else if (!explicit && row.managed) changes.push(planHarness(row, dir, "uninstall"));
  }
  const nativePlugins = remove ? [] : rows.filter(row => selected.includes(row.id) && row.id === "codex" &&
    fs.existsSync(row.configPath) && nativeCodexPluginEnabled(fs.readFileSync(row.configPath, "utf8"))).map(row => row.id);
  changes.push(...planSkills(root, selected.filter(id => !nativePlugins.includes(id as HarnessId)) as HarnessId[], remove, environment.home));
  if (!remove) {
    changes.push(...supervisorFiles(dir));
    const controller = path.join(dir, "controller.json");
    const controllerBefore = fs.existsSync(controller) ? fs.readFileSync(controller, "utf8") : null;
    const previousController = controllerBefore ? record(JSON.parse(controllerBefore) as unknown) : {};
    const install = globalInstall(root) ?? previousController.globalInstall;
    let npmCli = previousController.npmCli;
    try { npmCli = npmCliFile(dir); } catch { /* npm may be installed after local setup. */ }
    const controllerUnchanged = previousController.protocolVersion === 2 && previousController.controllerVersion === pkg.version &&
      previousController.globalCliVersion === pkg.version && typeof previousController.installedAt === "string";
    changes.push({ filePath: controller, before: controllerBefore,
      after: JSON.stringify({ protocolVersion: 2,controllerVersion: pkg.version,globalCliVersion: pkg.version,globalInstall: install,npmCli,
        installedAt: controllerUnchanged ? previousController.installedAt : new Date().toISOString() }, null, 2) + "\n" });
    for (const kind of ["host", "mcp", "plugin"] as const) {
      const filePath = path.join(dir, `${kind}.mjs`);
      changes.push({ filePath, before: fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null, after: launcherSource(kind) });
    }
    if (selected.includes("opencode")) {
      const filePath = path.join(dir, "v2", "index.ts");
      changes.push({ filePath, before: fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null, after: opencodeV2Launcher });
    }
    const filePath = path.join(dir, "runtime.json");
    const existing = fs.existsSync(filePath) ? parseRuntimeActivation(JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown) : null;
    const production = argv.includes("--production");
    const managed = packagedRuntime(root) && pkg.name === PRODUCT.packageName && typeof pkg.version === "string" && !(existing?.followBranch && !production);
    stage("runtime");
    const selectedRoot = managed ? dryRun ? path.join(dir, "releases", String(pkg.version), `node_modules/${PRODUCT.packageName}`) : await ensureManagedRelease(dir, String(pkg.version)) : root;
    const version = String(pkg.version ?? "0.0.0"), contractVersion = Number.isSafeInteger(pkg.toolContractVersion) ? Number(pkg.toolContractVersion) : 1;
    const currentDesired = existing ? desiredRuntime(existing) : null;
    const release: RuntimeRelease = currentDesired && samePath(currentDesired.root, selectedRoot) && currentDesired.version === version && currentDesired.contractVersion === contractVersion ?
      currentDesired : { root: selectedRoot,version,contractVersion,installedAt: new Date().toISOString() };
    const base = existing ?? { root: selectedRoot,version: String(pkg.version ?? "0.0.0"),schemaVersion: 2,desired: release };
    const desiredUnchanged = currentDesired === release;
    const activation = existing?.followBranch && !production || desiredUnchanged ? base : selectDesiredRuntime(base, release, desiredRuntime(base));
    const manifest = { ...activation,
      autoUpdate: argv.includes("--no-auto-update") ? false : argv.includes("--auto-update") ? true : existing?.autoUpdate ?? packagedRuntime(root),
      ...(production ? { channel: "production" as const,followBranch: false,pendingReload: true,automaticActivation: undefined } : {}) };
    changes.push({ filePath, before: fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null, after: JSON.stringify(manifest, null, 2) + "\n" });
  }
  stage("native_host_plan");
  const hosts = !remove ? (environment.planHosts ?? planNativeHosts)(dir, interpreter) : null;
  if (hosts) changes.push(...hosts.changes);
  stage("apply");
  const apply = () => applyTransaction(changes, dryRun, hosts ? () => {
    stage("native_host_register");
    if (process.platform !== "win32") fs.chmodSync(hosts.hostPath, 0o755);
    (environment.registerHosts ?? applyRegistryChanges)(hosts.registry);
  } : undefined);
  const result = dryRun ? apply() : await withRuntimeLock(dir, apply);
  stage("restart");
  const restarts = dryRun ? [] : await (environment.restart ?? offerRestart)(selected, argv.includes("--restart"), !argv.includes("--json"));
  stage("marketplace");
  const marketplace = !dryRun && !remove && nativePlugins.includes("codex") && pkg.name === "opencode-chromium" && packagedRuntime(root) ?
    await refreshBrowserMarketplace({ version: String(pkg.version), dir, ...(environment.home ? { home: path.join(environment.home, ".codex") } : {}) }) : null;
  return { ok: true, applied: !dryRun, dryRun, action: remove ? "uninstall" : "install", ...result, targets: selected,
    restarts, nativePlugins, marketplace,
    pluginUpdates: nativePlugins.includes("codex") ? [{ id: "codex", command: CODEX_MARKETPLACE_UPDATE,
      instruction: "Codex manages the plugin catalog separately from the browser runtime. Refresh the marketplace, then reopen Codex and select the updated plugin." }] : [],
    pendingReload: dryRun ? [] : rows.filter(row => selected.includes(row.id) && !restarts.some(restart => restart.id === row.id && restart.restarted)).map(row => ({ id: row.id,
      instruction: row.restart === "desktop" ? `Restart ${row.label} manually to reload MCP configuration.` : "Reconnect MCP or relaunch the terminal session to reload tools." })),
    warnings: hosts?.warnings ?? [],
    browserSetup: hosts ? `${dryRun ? "Will register" : "Registered"} native hosts for installed browsers. Install the browser extension. Firefox-based browsers also need their loopback Remote Agent configured (see docs/firefox.md).` :
      "Browser extension and native host registration were left in place." };
}

export function formatSetupResult(result: Awaited<ReturnType<typeof manageSetup>>): string {
  if (!result.applied && !("dryRun" in result)) return "Rerun npx -y opencode-chromium@latest setup and check your agent app before pressing Enter.";
  const targets = "targets" in result ? result.targets : [];
  const changed = "changedFiles" in result ? result.changedFiles : [];
  const preview = "dryRun" in result && result.dryRun;
  const completed = "action" in result && result.action === "uninstall" ? "Disconnected" : "Setup complete";
  const heading = preview ? "Preview" : changed.length ? completed : "Already up to date";
  const lines = [`${heading}: ${targets.join(", ") || "browser connection only"}.`,
    `${changed.length} file${changed.length === 1 ? "" : "s"} ${preview ? "would change" : "changed"}.`];
  if ("nativePlugins" in result && result.nativePlugins.length) lines.push("Codex uses its enabled native browser plugin; no duplicate MCP server or skill was added.");
  if ("pluginUpdates" in result) for (const entry of result.pluginUpdates) lines.push(`${entry.id}: ${entry.instruction} Run: ${entry.command}`);
  if (preview || completed === "Disconnected") {
    if ("browserSetup" in result) lines.push(result.browserSetup);
  } else {
    lines.push("Install or enable OpenCode Browser in the browser profile you want to use.",
      `  Chromium: https://chromewebstore.google.com/detail/opencode-chromium/${PRODUCT.chromiumExtensionId}`,
      "  In Edge, install from the Chrome Web Store and allow extensions from other stores if prompted.",
      "  Firefox: https://addons.mozilla.org/firefox/addon/opencode-browser-plugin/",
      "Follow the Firefox Remote Agent instructions at https://github.com/Quindart-com/opencode-chromium/blob/master/docs/firefox.md",
      "Open the extension popup and choose Retry if it shows the bridge is disconnected.");
  }
  if ("pendingReload" in result) for (const entry of result.pendingReload) lines.push(`${entry.id}: ${entry.instruction}`);
  if (!preview && completed !== "Disconnected") {
    if (targets.length) lines.push("Ask your agent to open https://example.com using the browser tools.");
    else lines.push("Run npx -y opencode-chromium@latest setup and select your agent app to connect its tools.");
  }
  if ("warnings" in result) for (const warning of result.warnings) lines.push(`Warning: ${warning}`);
  return lines.join("\n");
}
