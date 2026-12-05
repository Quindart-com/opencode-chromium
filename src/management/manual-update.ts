import fs from "node:fs";
import path from "node:path";
import { npmMetadata } from "../control/npm-client.ts";
import { createRuntimeUpdater,installGlobalRelease,newerRelease,refreshPublishedSetup,releaseVersion } from "../control/update.ts";
import { record } from "../shared/values.ts";
import { nativeCodexMcpEnabled } from "./configuration.ts";
import { detectHarnesses } from "./harnesses.ts";
import { refreshBrowserMarketplace } from "./marketplace.ts";
import { planSkills } from "./skills.ts";
import { applyTransaction } from "./transaction.ts";

function refreshInstalledSkills(root: string) {
  const targets = detectHarnesses().filter(row => row.managed && (row.id !== "codex" || !nativeCodexMcpEnabled(fs.readFileSync(row.configPath, "utf8")))).map(row => row.id);
  return applyTransaction(planSkills(root, targets)).changedFiles.length;
}

export async function publishedVersion(metadata: () => Promise<unknown> = npmMetadata) {
  const data = record(await metadata());
  if (data.name !== "opencode-chromium" || !releaseVersion(data.version)) throw new Error("invalid_release");
  return data.version;
}
export async function installPublishedUpdate(dir: string, {
  latest = () => publishedVersion(() => npmMetadata({ dir })), updater = createRuntimeUpdater({ dir }), approvedMajor = false,
  globalInstall = installGlobalRelease, refreshSkills = refreshInstalledSkills, refreshSetup = refreshPublishedSetup, refreshMarketplace = refreshBrowserMarketplace,
}: { latest?: typeof publishedVersion; updater?: ReturnType<typeof createRuntimeUpdater>; approvedMajor?: boolean; globalInstall?: typeof installGlobalRelease; refreshSkills?: typeof refreshInstalledSkills; refreshSetup?: typeof refreshPublishedSetup; refreshMarketplace?: typeof refreshBrowserMarketplace } = {}) {
  const before = updater.status({ includeParticipants: false });
  if (!before.supported || !releaseVersion(before.installedVersion)) return { ok: false, code: "unmanaged_runtime" };
  const version = await latest();
  if (newerRelease(before.installedVersion, version)) return { ok: true, code: "updated", version: before.installedVersion };
  await updater.tick(version, { manual: true, approvedMajor });
  const status = updater.status({ includeParticipants: false });
  if (status.state === "approval_required" || status.state === "retry" || status.state === "reconnect_required") return { ok: false, code: status.state, version };
  const waiting = status.stagedVersion === version;
  if (status.installedVersion !== version && !waiting) return { ok: false, code: "release_unavailable", version };
  await globalInstall(version, dir);
  const activation = record(JSON.parse(fs.readFileSync(path.join(dir, "runtime.json"), "utf8")) as unknown), staged = record(activation.stagedRelease);
  const root = staged.version === version ? staged.root : activation.root;
  if (typeof root === "string") {
    if (waiting) refreshSkills(root);
    else await refreshSetup(dir, root);
  }
  const marketplace = await refreshMarketplace({ version, dir });
  return { ok: true, code: waiting ? "update_waiting" : "updated", version, marketplace };
}
