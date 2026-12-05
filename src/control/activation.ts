import fs from "node:fs";
import path from "node:path";
import { desiredRuntime,selectDesiredRuntime,type RuntimeRelease } from "../shared/runtime-config.ts";
import { isNewerVersion } from "../shared/semver.ts";
import { atomicJson,runtimeIsQuiet } from "./leases.ts";
import { AUTOMATIC_ACTIVATION_GATE,parseRuntimeActivation,withRuntimeLock } from "./state.ts";

function releaseContract(root: string): number {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { toolContractVersion?: number };
    return Number.isSafeInteger(pkg.toolContractVersion) && Number(pkg.toolContractVersion) > 0 ? Number(pkg.toolContractVersion) : 1;
  } catch { return 1; }
}

/** Publish a validated desired target. Existing leases stay pinned. */
export async function activateRelease(dir: string, next: {
  root: string; version: string; contractVersion?: number; expectedGeneration?: number; manual?: boolean;
}, { automatic = false, now = Date.now, online = (): boolean => true, preparing = () => {} } = {}) {
  const file = path.join(dir, "runtime.json");
  const commit = () => {
    const current = parseRuntimeActivation(JSON.parse(fs.readFileSync(file, "utf8")) as unknown);
    if (current.followBranch || next.expectedGeneration !== undefined && (current.generation ?? 0) !== next.expectedGeneration) return false;
    if (!next.manual && (current.autoUpdate === false || current.blockedAutomaticVersion && !isNewerVersion(next.version, current.blockedAutomaticVersion))) return false;
    if (automatic && (!online() || !runtimeIsQuiet(dir, now()))) return false;
    const previous = desiredRuntime(current);
    if (previous.root === next.root && previous.version === next.version) return true;
    const desired: RuntimeRelease = { root: next.root, version: next.version,
      contractVersion: next.contractVersion ?? releaseContract(next.root), installedAt: new Date().toISOString(), activatedAt: new Date().toISOString() };
    preparing();
    atomicJson(file, selectDesiredRuntime({ ...current, blockedAutomaticVersion: undefined, automaticActivation: automatic || undefined }, desired, previous));
    return true;
  };
  return withRuntimeLock(dir, () => automatic ? withRuntimeLock(dir, commit, AUTOMATIC_ACTIVATION_GATE) : commit());
}

export async function rollbackRelease(dir: string) {
  const file = path.join(dir, "runtime.json");
  return withRuntimeLock(dir, () => {
    const current = parseRuntimeActivation(JSON.parse(fs.readFileSync(file, "utf8")) as unknown);
    if (!current.fallback) return { ok: false, code: "fallback_unavailable" };
    const desired = desiredRuntime(current);
    const blockedAutomaticVersion = isNewerVersion(desired.version, current.fallback.version) ? desired.version : undefined;
    atomicJson(file, selectDesiredRuntime({ ...current, blockedAutomaticVersion, automaticActivation: undefined }, { ...current.fallback, activatedAt: new Date().toISOString() }, desired));
    return { ok: true, code: "rollback_started", version: current.fallback.version };
  });
}
