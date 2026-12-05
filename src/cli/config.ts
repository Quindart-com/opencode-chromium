import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ConfigOptions,HarnessId } from "../management/configuration.ts";
import { planConfiguration } from "../management/configuration.ts";
import { harnessConfigPath } from "../management/harness-paths.ts";
import { applyTransaction } from "../management/transaction.ts";
import { runtimeDir } from "./native-host.ts";
import { chooseNodeRuntime } from "./node-runtime.ts";

export function packageRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function configPath(client: HarnessId, explicit?: string) {
  if (explicit) return path.resolve(explicit);
  return harnessConfigPath(client);
}

export function backup(filePath: fs.PathLike, { now = new Date() } = {}) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const base = `${filePath}.bak-${stamp}`;
  let target = base;
  let suffix = 0;
  while (fs.existsSync(target)) target = `${base}-${++suffix}`;
  fs.copyFileSync(filePath, target, fs.constants.COPYFILE_EXCL);
  return target;
}

export function updateClientConfig({ client, filePath, action = "install", serverPath = "", dryRun = false, version, interpreter }: Omit<ConfigOptions, "serverPath"> & { filePath?: string; serverPath?: string; dryRun?: boolean }) {
  const target = configPath(client, filePath);
  const existed = fs.existsSync(target);
  const before = existed ? fs.readFileSync(target, "utf8") : "";
  const dir = path.basename(serverPath) === "mcp.mjs" ? path.dirname(serverPath) : runtimeDir();
  const node = interpreter ?? (action === "install" && client !== "opencode" ? chooseNodeRuntime(dir, dryRun) : undefined);
  const after = planConfiguration(before, { client, serverPath, action, version, interpreter: node });
  const result = applyTransaction([{ filePath: target, before: existed ? before : null, after }], dryRun);
  return { client, action, filePath: target, changed: before !== after, dryRun, backup: result.backups[0] ?? null, before, after };
}
