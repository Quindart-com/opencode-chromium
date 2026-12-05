import { execFile } from "node:child_process";
import { createHash,randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isFile } from "../shared/node-files.ts";
import { FrameDecoder,writeFrame } from "../shared/node-framing.ts";
import { PRODUCT } from "../shared/product.ts";
import { desiredRuntime,type RuntimeActivation } from "../shared/runtime-config.ts";
import { isMajorUpgrade,isNewerVersion,validVersion } from "../shared/semver.ts";
import { record } from "../shared/values.ts";
import { activateRelease } from "./activation.ts";
import { atomicJson,participantActive,participantBusy,participants,runtimeIsQuiet } from "./leases.ts";
import { globalInstallCommand,globalInstallTarget,globalPackage,npmCliFile,npmMetadata,npmNode } from "./npm-client.ts";
import { runProcess } from "./process.ts";
import { activeRuntimeLeases,parseRuntimeActivation,withRuntimeLock } from "./state.ts";

interface ProfileRegistration { ipcPath: string; hostPid?: number }

const read = (file: string): Record<string, unknown> | null => { try { return record((JSON.parse(fs.readFileSync(file, "utf8")) as unknown)); } catch { return null; } };
const activationAt = (file: string): RuntimeActivation | null => { try { return parseRuntimeActivation(read(file)); } catch { return null; } };
type FailurePhase = "install" | "validation" | "activation";
export interface UpdateState { state?: string; targetVersion?: string; retryAt?: number; reason?: string; checkedAt?: number; failurePhase?: FailurePhase }
const RELEASE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DISCOVERY_RETRY_MS = 15 * 60 * 1000;
const UPDATE_WORKER_LOCK = "update-worker.lock";
const GLOBAL_UPDATE_LOCK = "global-update.lock";
const INSTALL_WAIT_MS = 7 * 60 * 1000;
const RELEASE_ARCHIVE = "release.tgz";
const fetchFlags = ["--prefer-offline", "--fetch-retries=0"];
export const networkAvailable = () => Object.values(os.networkInterfaces()).some(entries => entries?.some(entry => !entry.internal));
type DiscoveryError = "release_unavailable" | "invalid_release";
interface ReleaseCheck { lastCheckAt?: number; lastSuccessfulCheckAt?: number; nextCheckAt?: number; latestVersion?: string; error?: DiscoveryError }
const releaseCheckAt = (file: string): ReleaseCheck => {
  const value = read(file);
  return {
    lastCheckAt: typeof value?.lastCheckAt === "number" ? value.lastCheckAt : undefined,
    lastSuccessfulCheckAt: typeof value?.lastSuccessfulCheckAt === "number" ? value.lastSuccessfulCheckAt : undefined,
    nextCheckAt: typeof value?.nextCheckAt === "number" ? value.nextCheckAt : undefined,
    latestVersion: releaseVersion(value?.latestVersion) ? value.latestVersion : undefined,
    error: value?.error === "release_unavailable" || value?.error === "invalid_release" ? value.error : undefined,
  };
};
const updateAt = (file: string): UpdateState => {
  const value = read(file);
  return { state: typeof value?.state === "string" ? value.state : undefined, targetVersion: typeof value?.targetVersion === "string" ? value.targetVersion : undefined,
    retryAt: typeof value?.retryAt === "number" ? value.retryAt : undefined, reason: typeof value?.reason === "string" ? value.reason : undefined,
    checkedAt: typeof value?.checkedAt === "number" ? value.checkedAt : undefined,
    failurePhase: value?.failurePhase === "install" || value?.failurePhase === "validation" || value?.failurePhase === "activation" ? value.failurePhase : undefined };
};
export function queryRuntimeActivity(profile: Pick<ProfileRegistration, "ipcPath" | "hostPid">) {
  return new Promise<Record<string, unknown> | null>(resolve => {
    const socket = net.createConnection(profile.ipcPath);
    const finish = (value: Record<string, unknown> | null): void => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => finish(null), 1500);
    const decoder = new FrameDecoder({ onMessage: message => finish(record(record(message).result)) });
    socket.on("connect", () => { void writeFrame(socket, { jsonrpc: "2.0", id: 1, method: "runtime.activity", params: {} }).catch(() => finish(null)); });
    socket.on("data", chunk => { try { decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk); } catch { finish(null); } });
    socket.on("error", () => {
      // A dead host alone does not prove that its extension has no retained tabs.
      finish(null);
    });
  });
}
function write(file: string, value: object) {
  atomicJson(file, value);
}
export const releaseVersion = (value: unknown): value is string => validVersion(value) && /^\d+\.\d+\.\d+$/.test(value);
export function newerRelease(first: unknown, second: unknown) {
  return isNewerVersion(first, second);
}
export const packagedRuntime = (root: string): boolean => !fs.existsSync(path.join(root, "src")) && !fs.existsSync(path.join(root, ".git"));
export function validateRelease(root: string, version: string) {
  const pkg = read(path.join(root, "package.json"));
  if (pkg?.name !== PRODUCT.packageName || pkg.version !== version || !packagedRuntime(root)) throw new Error("Invalid release");
  if (pkg.runtimeControllerProtocol === 2) {
    const current = pkg.browserContractVersion, supported = pkg.supportedBrowserContractVersions;
    if (!Number.isSafeInteger(current) || Number(current) < 1 || !Array.isArray(supported) ||
      supported.some(value => !Number.isSafeInteger(value) || Number(value) < 1) || new Set(supported).size !== supported.length ||
      !supported.includes(current) || Number(current) > 1 && !supported.includes(Number(current) - 1)) throw new Error("Invalid browser compatibility contract");
  }
  const build = read(path.join(root, "dist/build-manifest.json"));
  if (build?.name !== PRODUCT.packageName || build.version !== version || typeof build.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(build.sha256)) throw new Error("Invalid release manifest");
  for (const file of ["dist/cli/index.js", "dist/adapters/mcp/server.js", "dist/adapters/opencode/index.js", "native-host/dist/runtime.js", "extension/manifest.json", "extension-firefox/manifest.json"]) {
    if (!isFile(path.join(root, file))) throw new Error("Incomplete release");
  }
  for (const folder of ["extension", "extension-firefox"]) if (read(path.join(root, folder, "manifest.json"))?.version !== version) throw new Error("Release version mismatch");
  if (pkg.runtimeSupervisorProtocol === 1) for (const file of ["runtime-coordinator.js", "runtime-supervisor.js", "runtime-worker.js", "runtime-participants.js", "runtime-activation.js", "runtime-lifecycle.js"]) {
    if (!isFile(path.join(root, "native-host/dist", file))) throw new Error("Incomplete managed runtime");
  }
  if (pkg.runtimeControllerProtocol === 2) for (const file of ["browser-broker.js", "browser-compatibility.js", "controller.js", "jobs.js", "mcp-supervisor.js", "mcp-worker.js", "state.js", "leases.js", "update.js"]) {
    if (!isFile(path.join(root, "dist/control", file))) throw new Error("Incomplete runtime controller");
  }
  if (typeof build.files === "number") {
    const dist = path.join(root, "dist");
    const files = fs.readdirSync(dist, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => path.relative(dist, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, "/"))
      .filter(file => file !== "build-manifest.json").sort();
    const hash = createHash("sha256");
    for (const file of files) hash.update(file).update(fs.readFileSync(path.join(dist, file)));
    if (files.length !== build.files || hash.digest("hex") !== build.sha256) throw new Error("Release build checksum mismatch");
  }
}

async function packRelease(destination: string, version: string, specification: string, dir: string | undefined, automatic: boolean) {
  await runProcess(npmNode(dir), [npmCliFile(dir), "pack", "--ignore-scripts", ...(automatic ? fetchFlags : []), specification],
    { cwd: destination, timeoutMs: 180000 });
  const archive = path.join(destination, RELEASE_ARCHIVE);
  const packed = path.join(destination, `${PRODUCT.packageName}-${version}.tgz`);
  fs.writeFileSync(archive + ".sha256", createHash("sha256").update(await fs.promises.readFile(packed)).digest("hex"));
  fs.renameSync(packed, archive);
  return archive;
}

export async function installRelease(stage: string, version: string, dir?: string, automatic = false) {
  const node = npmNode(dir);
  fs.writeFileSync(path.join(stage, "package.json"), '{"private":true}\n');
  const archive = await packRelease(stage, version, `${PRODUCT.packageName}@${version}`, dir, automatic);
  await runProcess(node, [npmCliFile(dir), "install", "--prefix", stage, "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false",
    ...(automatic ? fetchFlags : []), archive], { cwd: stage, timeoutMs: 180000 });
  const root = path.join(stage, `node_modules/${PRODUCT.packageName}`);
  validateRelease(root, version);
  const { stdout } = await promisify(execFile)(node, [path.join(root, "dist/cli/index.js"), "version"], { cwd: root, timeout: 15000, windowsHide: true });
  if (record(JSON.parse(stdout)).version !== version) throw new Error("Release executable version mismatch");
}
export async function installGlobalRelease(version: string, dir: string) {
  if (!releaseVersion(version)) throw new Error("Invalid production release");
  await withRuntimeLock(dir, async () => {
    const command = globalInstallCommand(dir, PRODUCT.packageName + "@" + version);
    await runProcess(command.executable, command.args, { cwd: command.cwd ?? dir, env: command.env, timeoutMs: 180000 });
  }, GLOBAL_UPDATE_LOCK, INSTALL_WAIT_MS);
}

async function syncGlobalRelease(dir: string, release: { root: string; version: string }, online: () => boolean) {
  const install = globalInstallTarget(dir);
  if (!install) return true;
  const current = globalPackage(install)?.version;
  if (!releaseVersion(current)) return true;
  let version = current;
  if (newerRelease(release.version, current)) {
    const destination = path.join(dir, "releases", release.version);
    if (path.resolve(release.root) !== path.resolve(destination, "node_modules", PRODUCT.packageName)) return false;
    let archive = path.join(destination, RELEASE_ARCHIVE);
    if (!isFile(archive)) {
      // Releases staged by the previous controller can be packed locally.
      validateRelease(release.root, release.version);
      archive = await packRelease(destination, release.version, release.root, dir, true);
    }
    const expected = await fs.promises.readFile(archive + ".sha256", "utf8");
    if (createHash("sha256").update(await fs.promises.readFile(archive)).digest("hex") !== expected) throw new Error("Staged archive checksum mismatch");
    const activation = activationAt(path.join(dir, "runtime.json"));
    if (!activation || activation.root !== release.root || activation.autoUpdate === false || activation.followBranch || !online()) return false;
    const command = globalInstallCommand(dir, archive, { install, automatic: true });
    await runProcess(command.executable, command.args, { cwd: command.cwd ?? dir, env: command.env, timeoutMs: 180000 });
    if (globalPackage(install)?.version !== release.version) throw new Error("Global CLI version mismatch");
    version = release.version;
  }
  await withRuntimeLock(dir, () => {
    const file = path.join(dir, "controller.json"), metadata = read(file);
    if (metadata) write(file, { ...metadata, globalCliVersion: version });
  });
  return true;
}

export async function refreshPublishedSetup(dir: string, root: string) {
  const cli = path.join(root, "dist", "cli", "index.js");
  await runProcess(npmNode(dir), [cli, "setup", "--all", "--production", "--json"], {
    cwd: root, env: { ...process.env, [PRODUCT.runtimeEnvironment]: dir }, timeoutMs: 180000,
  });
}

export async function garbageCollectReleases(dir: string, now = Date.now(), graceMs = 7 * 24 * 60 * 60 * 1000) {
  return withRuntimeLock(dir, () => collectReleases(dir, now, graceMs), UPDATE_WORKER_LOCK, 0).catch(() => []);
}

function collectReleases(dir: string, now: number, graceMs: number) {
  const releases = path.resolve(dir, "releases"), manifest = activationAt(path.join(dir, "runtime.json"));
  if (!manifest || !fs.existsSync(releases)) return [];
  const roots = new Set([desiredRuntime(manifest).root, manifest.fallback?.root, manifest.stagedRelease?.root]
    .filter((value): value is string => typeof value === "string").map(value => path.resolve(value)));
  const install = globalInstallTarget(dir);
  if (install?.manager === "bun") {
    const spec = record(read(path.join(install.prefix, "package.json"))?.dependencies)[PRODUCT.packageName];
    const archive = typeof spec === "string" ? spec.replace(/^file:/, "") : "";
    if (path.isAbsolute(archive)) roots.add(path.resolve(archive));
  }
  let live: string[];
  try { live = participants(dir).filter(row => participantActive(row) && typeof row.root === "string").map(row => path.resolve(row.root!)); }
  catch { return []; }
  const removed: string[] = [];
  for (const entry of fs.readdirSync(releases, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.resolve(releases, entry.name);
    if (path.dirname(candidate) !== releases || [...roots, ...live].some(root => root === candidate || root.startsWith(candidate + path.sep))) continue;
    const stat = fs.statSync(candidate);
    if (now - stat.mtimeMs < graceMs) continue;
    fs.rmSync(candidate, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

export function createRuntimeUpdater({
  dir, install = installRelease, metadata = () => npmMetadata({ dir, automatic: true }), now = Date.now,
  online = networkAvailable, activate = activateRelease, syncGlobal = syncGlobalRelease,
}: {
  dir: string; install?: typeof installRelease; metadata?: () => Promise<unknown>; now?: () => number;
  online?: () => boolean; activate?: typeof activateRelease; syncGlobal?: typeof syncGlobalRelease;
}) {
  const manifestFile = path.join(dir, "runtime.json"), statusFile = path.join(dir, "update-status.json");
  const discoveryFile = path.join(dir, "update-check.json");
  const globalFile = path.join(dir, "global-update.json");
  let running: Promise<void>|null = null;
  let checking = false;
  function status({ includeParticipants = true } = {}) {
    const activation = activationAt(manifestFile);
    const desired = activation ? desiredRuntime(activation) : null;
    const supported = !!desired?.root && !activation?.followBranch && packagedRuntime(desired.root);
    const saved = updateAt(statusFile);
    // A direct setup can activate a newer release than the last background check.
    const update = newerRelease(desired?.version, saved.targetVersion) ? {} : saved;
    const participant = includeParticipants ? participantStatus(desired?.version) : {};
    const loadedVersions = "loadedVersions" in participant && Array.isArray(participant.loadedVersions) ? participant.loadedVersions : [];
    const draining = desired && loadedVersions.some((version: string) => version !== desired.version);
    let state = update.state ?? "ready";
    if (state === "activating" && desired?.version === update.targetVersion) state = "draining";
    if (includeParticipants && !("registryError" in participant) && (state === "ready" || state === "draining")) state = draining ? "draining" : "ready";
    const globalUpdate = updateAt(globalFile);
    return { supported, enabled: supported && activation?.autoUpdate !== false, installedVersion: desired?.version ?? null,
      desired: desired ?? null, fallback: activation?.fallback ?? null, stagedVersion: activation?.stagedRelease?.version ?? null, ...participant,
      ...update, state, targetVersion: update.targetVersion ?? desired?.version, releaseCheck: releaseCheckAt(discoveryFile),
      globalUpdateFailed: activation?.automaticActivation === true && globalUpdate.targetVersion === desired?.version && globalUpdate.state === "retry",
      ...(!supported ? { state: "manual", reason: "Development or unmanaged installation; run setup from a published package." } : {}) };
  }
  function participantStatus(desiredVersion?: string) {
    try { const rows = participants(dir).filter(participantActive); return { blockerCount: rows.filter(row => participantBusy(row) && row.version !== desiredVersion).length + activeRuntimeLeases(dir), loadedVersions: [...new Set(rows.map(row => row.version))].sort(), workers: rows.map(row => ({ kind: row.kind, version: row.version, desiredVersion: row.desiredVersion ?? desiredVersion ?? null, draining: row.version !== desiredVersion })) }; }
    catch { return { blockerCount: 1, loadedVersions: [], registryError: true }; }
  }
  async function configure(enabled: boolean) {
    if (typeof enabled !== "boolean") throw new Error("Expected an update preference");
    await withRuntimeLock(dir, () => {
      const activation = activationAt(manifestFile); if (!activation) throw new Error("Run setup first");
      write(manifestFile, { ...activation, autoUpdate: enabled });
    });
    return status();
  }
  const save = (value: UpdateState): void => write(statusFile, { ...value, checkedAt: now() });
  function schedule(target: unknown) {
    if (releaseVersion(target) && status({ includeParticipants: false }).enabled && newerRelease(target, activationAt(manifestFile)?.version) && updateAt(statusFile)?.targetVersion !== target) save({ state: "waiting", targetVersion: target });
  }
  async function tick(target: unknown, { manual = false, approvedMajor = false } = {}) {
    if (running) return running;
    running = check(target, manual, approvedMajor).catch(() => { /* Update failures never interrupt browsing. */ }).finally(() => { running = null; });
    return running;
  }
  async function discover() {
    if ((releaseCheckAt(discoveryFile).nextCheckAt ?? 0) > now()) return;
    // Reserve the check across browser profiles, then release the gate before npm I/O.
    const attempt = await withRuntimeLock(dir, () => {
      const previous = releaseCheckAt(discoveryFile);
      const started = now();
      if (!status({ includeParticipants: false }).enabled || !online() || (previous.nextCheckAt ?? 0) > started) return null;
      const pending = { ...previous, lastCheckAt: started, nextCheckAt: started + DISCOVERY_RETRY_MS };
      write(discoveryFile, pending);
      return pending;
    }, "update-discovery.lock");
    if (!attempt) return;
    let release: Record<string, unknown>;
    try {
      release = record(await metadata());
    } catch {
      write(discoveryFile, { ...attempt, error: "release_unavailable" });
      return;
    }
    if (release.name !== PRODUCT.packageName || !releaseVersion(release.version)) {
      write(discoveryFile, { ...attempt, error: "invalid_release" });
      return;
    }
    const checked = now();
    write(discoveryFile, { ...attempt, lastSuccessfulCheckAt: checked, nextCheckAt: checked + RELEASE_CHECK_INTERVAL_MS,
      latestVersion: release.version, error: undefined });
  }
  async function checkForUpdates() {
    if (checking || !online() || !status({ includeParticipants: false }).enabled) return;
    checking = true;
    try {
      // A discovery backoff must never delay a staged release's idle check.
      const discovery = discover().catch(() => {});
      const advance = () => {
        const latest = releaseCheckAt(discoveryFile).latestVersion;
        const staged = activationAt(manifestFile)?.stagedRelease?.version;
        return tick(newerRelease(staged, latest) ? staged : latest ?? staged);
      };
      await advance();
      await discovery;
      await advance();
    } finally { checking = false; }
  }
  function eligible(current: RuntimeActivation | null, target: string, manual: boolean) {
    return current && !current.followBranch && packagedRuntime(current.root) && newerRelease(target, current.version) &&
      (manual || current.autoUpdate !== false &&
        (!current.blockedAutomaticVersion || newerRelease(target, current.blockedAutomaticVersion)));
  }
  async function updateGlobal() {
    const current = activationAt(manifestFile);
    if (!current?.automaticActivation || current.followBranch || current.autoUpdate === false || !online()) return;
    const desired = desiredRuntime(current);
    const due = () => {
      const last = updateAt(globalFile);
      return last.targetVersion !== desired.version || last.state !== "ready" && (last.retryAt ?? 0) <= now();
    };
    if (!due()) return;
    await withRuntimeLock(dir, async () => {
      const activation = activationAt(manifestFile);
      if (!due() || !activation?.automaticActivation || activation.autoUpdate === false || activation.followBranch ||
        activation.root !== desired.root || activation.generation !== current.generation || !online()) return;
      // Reserve retries before invoking a package manager, including across crashes.
      write(globalFile, { state: "installing", targetVersion: desired.version, retryAt: now() + DISCOVERY_RETRY_MS });
      try {
        if (await syncGlobal(dir, desired, online)) write(globalFile, { state: "ready", targetVersion: desired.version });
        else fs.rmSync(globalFile, { force: true });
      } catch {
        write(globalFile, { state: "retry", targetVersion: desired.version, retryAt: now() + DISCOVERY_RETRY_MS });
      }
    }, GLOBAL_UPDATE_LOCK, 0).catch(() => { /* The desired runtime is independent of the CLI install. */ });
  }
  async function check(target: unknown, manual: boolean, approvedMajor: boolean) {
    try {
      if ((manual || online()) && releaseVersion(target) && eligible(activationAt(manifestFile), target, manual)) await stageAndActivate(target, manual, approvedMajor);
    } finally {
      if (!manual) await updateGlobal();
    }
  }
  async function stageAndActivate(target: string, manual: boolean, approvedMajor: boolean) {
    await withRuntimeLock(dir, async () => {
      // This long-lived worker lock is separate from the short launch gate.
      const destination = path.join(dir, "releases", target), root = path.join(destination, `node_modules/${PRODUCT.packageName}`);
      const stage = path.join(dir, `update-stage-${randomUUID()}`);
      let failurePhase: FailurePhase = "validation";
      try {
        const current = activationAt(manifestFile);
        if (!current || !eligible(current, target, manual) || !manual && !online()) return;
        const last = updateAt(statusFile);
        if (!manual && last.targetVersion === target && (last.retryAt ?? 0) > now()) return;
        const major = isMajorUpgrade(target, current.version) ? Number(target.split(".")[0]) : undefined;
        if (major !== undefined && !approvedMajor && current.approvedMajor !== major) {
          if (last.state !== "approval_required" || last.targetVersion !== target) save({ state: "approval_required", targetVersion: target, reason: "A major upgrade requires explicit approval." });
          return;
        }
        const alreadyStaged = current.stagedRelease?.version === target && current.stagedRelease.root === root && fs.existsSync(destination);
        if (alreadyStaged && !manual && !runtimeIsQuiet(dir, now())) return;
        if (!fs.existsSync(destination)) {
          failurePhase = "install";
          save({ state: "downloading", targetVersion: target, retryAt: now() + INSTALL_WAIT_MS });
          fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
          await install(stage, target, dir, !manual);
          failurePhase = "validation";
          validateRelease(path.join(stage, `node_modules/${PRODUCT.packageName}`), target);
          fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.renameSync(stage, destination);
        } else validateRelease(root, target);
        failurePhase = "activation";
        const staged = alreadyStaged || await withRuntimeLock(dir, () => {
          const activation = activationAt(manifestFile);
          if (!activation || activation.root !== current.root || activation.generation !== current.generation || !eligible(activation, target, manual)) return false;
          write(manifestFile, { ...activation, ...(major === undefined ? {} : { approvedMajor: major }), stagedRelease: { root, version: target } });
          return true;
        });
        if (!staged) {
          save({ state: "waiting", targetVersion: target });
          return;
        }
        save({ state: "staged", targetVersion: target });
        if (!manual && !online()) return;
        const activated = await activate(dir, { root, version: target, expectedGeneration: current.generation ?? 0, manual },
          { automatic: !manual, now, online, preparing: () => save({ state: "activating", targetVersion: target }) });
        if (activated) save({ state: "draining", targetVersion: target });
      } catch (error) {
        if (error instanceof Error && /reconnect|contract|supervisor/i.test(error.message)) {
          save({ state: "reconnect_required", targetVersion: target, retryAt: now() + RELEASE_CHECK_INTERVAL_MS, failurePhase, reason: "This release changes the MCP contract. Run setup and reconnect MCP to adopt it." }); return;
        }
        save({ state: "retry", targetVersion: target, retryAt: now() + RELEASE_CHECK_INTERVAL_MS, failurePhase,
          reason: "Release unavailable or installation failed. Retrying later; your current runtime is unchanged." });
      } finally {
        // Only this worker's unique staging directory can be removed. Releases
        // remain immutable, including old versions still imported by an agent.
        if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
      }
    }, UPDATE_WORKER_LOCK, manual ? INSTALL_WAIT_MS : 0);
  }
  return { status, configure, schedule, tick, checkForUpdates };
}

export function createIdleUpdateCheck({ updater, nativeVersion, target, active, canReconnect, retire, now = Date.now, quietMs = 60000 }: { updater: ReturnType<typeof createRuntimeUpdater>; nativeVersion: string; target(): string | null | undefined; active(): boolean; canReconnect(): Promise<boolean>; retire(): void; now?: () => number; quietMs?: number }) {
  let checking = false, idleSince = now();
  return async () => {
    if (checking || !target()) return;
    checking = true;
    try {
      if (!updater.status({ includeParticipants: false }).enabled) return;
      await updater.tick(target());
      if (active()) { idleSince = now(); return; }
      if (now() - idleSince < quietMs) return;
      const state = updater.status({ includeParticipants: false });
      if (!state.enabled || !newerRelease(state.installedVersion, nativeVersion)) return;
      if (await canReconnect() && !active()) retire();
    } catch { /* Neither update failures nor busy profiles interrupt browsing. */ }
    finally { checking = false; }
  };
}
