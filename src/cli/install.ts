import path from "node:path";
import type { HarnessId } from "../management/configuration.ts";
import { harnessClients } from "../shared/harnesses.ts";
import { packageRoot,updateClientConfig } from "./config.ts";
import { runtimeDir } from "./native-host.ts";
import { chooseNodeRuntime } from "../shared/node-runtime.ts";
import { installSkills,uninstallSkills } from "./skills.ts";

export interface ClientInstallOptions {
  client: HarnessId | "skills";
  config?: string;
  dryRun?: boolean;
  serverPath?: string;
  pluginPath?: string;
  version?: string;
}

export const SUPPORTED_CLIENTS: string[] = [...harnessClients, "skills"];

export function installClient({ client, config, dryRun = false, serverPath, pluginPath, version }: ClientInstallOptions) {
  if (!SUPPORTED_CLIENTS.includes(client)) throw new Error(`--client must be ${SUPPORTED_CLIENTS.join(", ")}`);
  if (client === "skills") return installSkills({ dryRun });
  const entry = serverPath ?? path.join(packageRoot(), "dist", "adapters", "mcp", "server.js");
  // `link` registers the stable launcher instead of this checkout, so the
  // entry survives branch switches and version changes.
  const nativeEntry = pluginPath ?? path.join(packageRoot(), "dist", "adapters", "opencode", "index.js");
  const interpreter = client === "opencode" ? undefined : chooseNodeRuntime(serverPath ? path.dirname(serverPath) : runtimeDir(), dryRun);
  return updateClientConfig({ client, filePath: config, serverPath: client === "opencode" ? nativeEntry : entry, action: "install", dryRun, version, interpreter });
}

export function uninstallClient({ client, config, dryRun = false, serverPath }: ClientInstallOptions) {
  if (!SUPPORTED_CLIENTS.includes(client)) throw new Error(`--client must be ${SUPPORTED_CLIENTS.join(", ")}`);
  if (client === "skills") return uninstallSkills({ dryRun });
  const nativeEntry = path.join(packageRoot(), "dist", "adapters", "opencode", "index.js");
  return updateClientConfig({ client, filePath: config, action: "uninstall", dryRun,
    serverPath: client === "opencode" ? nativeEntry : client === "opencode-mcp" ? "" : serverPath ?? path.join(runtimeDir(), "mcp.mjs"),
    alternateServerPath: path.join(packageRoot(), "dist", "adapters", "mcp", "server.js") });
}

export { packageRoot };
