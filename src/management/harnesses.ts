import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runtimeDir } from "../cli/native-host.ts";
import { chooseNodeRuntime } from "../shared/node-runtime.ts";
import { harnessDefinitions,harnessEnv,harnessTargets } from "../shared/harnesses.ts";
import { record } from "../shared/values.ts";
import { type HarnessId,managedConfiguration,planConfiguration } from "./configuration.ts";
import { existingFile,findExecutable,windowsAppPath } from "./executable-discovery.ts";
import { harnessConfigPath } from "./harness-paths.ts";
import type { FileChange } from "./transaction.js";

export interface Harness {
  id: HarnessId;
  label: string;
  detected: boolean;
  installed?: boolean;
  version: string | null;
  configPath: string;
  supported: boolean;
  restart: "desktop" | "terminal";
  executable: string | null;
  managed: boolean;
}

export function* adjacentHarnessPackages(binary: string, packages: readonly string[]) {
  for (const name of packages) {
    const root = path.join(path.dirname(binary), "node_modules", name);
    try {
      const manifest = record(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")));
      yield { root, manifest };
    } catch { /* Try the supported legacy package. */ }
  }
}

export function harnessVersion(binary: string | null): string | null {
  if (!binary) return null;
  if (/\.(cmd|ps1)$/.test(binary)) {
    const command = path.basename(binary).replace(/\.(cmd|ps1)$/, "");
    const packages = Object.values(harnessDefinitions).find(row => row.command === command)?.packages ?? [];
    for (const { manifest } of adjacentHarnessPackages(binary, packages)) return manifest.version as string;
    return null;
  }
  const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 3000, windowsHide: true });
  return result.status === 0 ? result.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null : null;
}
export function harnessServerPath(dir: string, client: HarnessId) {
  return path.join(dir, client === "opencode" ? "plugin.mjs" : "mcp.mjs");
}
export function detectHarnesses(home = os.homedir(), { versions = true, dir = runtimeDir() } = {}): Harness[] {
  return harnessTargets.map(id => {
    const definition = harnessDefinitions[id], supported = id !== "claude-desktop" || process.platform !== "linux";
    let filePath = harnessConfigPath(id, home);
    if (id === "opencode" && !process.env[harnessEnv(id, "CONFIG")] && fs.existsSync(filePath + "c")) filePath += "c";
    const override = process.env[harnessEnv(id, "EXECUTABLE")];
    const executableOnPath = definition.command && !override ? findExecutable(definition.command) : null;
    const t3Home = process.env.T3CODE_HOME?.trim() || path.join(home, ".t3");
    const binary = override ? existingFile(override) : executableOnPath ?? (id === "windsurf" ? findExecutable("devin-desktop") :
      id === "t3" ? existingFile(path.join(t3Home, "bin", process.platform === "win32" ? "t3.cmd" : "t3")) : null);
    const editor = Boolean(definition.desktop) && "standaloneMcp" in definition && id !== "antigravity";
    let guiInstalled = false;
    if (!override && definition.desktop && (!editor || !binary)) {
      const names = id === "windsurf" ? ["Devin", "Devin Desktop", definition.desktop] : [definition.desktop];
      if (process.platform === "darwin") guiInstalled = ["/Applications", path.join(home, "Applications")].some(root => names.some(name => fs.existsSync(path.join(root, name + ".app", "Contents", "MacOS"))));
      if (process.platform === "win32") {
        const executable = definition.desktop + ".exe", local = process.env.LOCALAPPDATA;
        const roots = [local, process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]].filter((value): value is string => !!value);
        const relativePaths = id === "vscode" ? ["Microsoft VS Code/Code.exe"] : names.map(name => path.join(name, name + ".exe"));
        guiInstalled = (!editor && !!windowsAppPath(executable)) || roots.some(root => ["Programs", ""].some(prefix =>
          relativePaths.some(file => !!existingFile(path.join(root, prefix, file)))));
        if (!guiInstalled && id === "claude-desktop" && local) {
          const root = path.join(local, "AnthropicClaude");
          try { guiInstalled = !!existingFile(path.join(root, executable)) || fs.readdirSync(root).filter(name => /^app-\d/.test(name)).some(name => !!existingFile(path.join(root, name, executable))); } catch { /* No Squirrel installation. */ }
        }
      }
    }
    if (!override && id === "t3" && !guiInstalled) {
      if (process.platform === "win32") {
        const local = process.env.LOCALAPPDATA;
        if (local) for (const root of [path.join(local, "Programs", "t3code"), path.join(local, "t3code")]) {
          try { if (fs.readdirSync(root).some(name => /^t3 code.*\.exe$/i.test(name))) { guiInstalled = true; break; } } catch { /* No T3 Code desktop installation. */ }
        }
      } else if (process.platform === "darwin") {
        guiInstalled = ["/Applications", path.join(home, "Applications")].some(root => fs.existsSync(path.join(root, "T3 Code.app")));
      } else {
        try { guiInstalled = fs.readdirSync(path.join(home, ".local", "share", "applications")).some(name => /^t3.*\.desktop$/i.test(name)); } catch { /* No T3 Code desktop entry. */ }
      }
    }
    const config = fs.existsSync(filePath), installed = supported && !!(binary || guiInstalled);
    return { id, label: definition.label, configPath: filePath, supported, installed, detected: Boolean(installed || config),
      version: id !== "antigravity" && !editor && (versions || /\.(cmd|ps1)$/i.test(binary ?? "")) ? harnessVersion(binary) : null,
      executable: binary, restart: editor || id === "claude-desktop" || id === "antigravity" ? "desktop" as const : "terminal" as const,
      managed: config && managedConfiguration(fs.readFileSync(filePath, "utf8"), id, harnessServerPath(dir, id)) };
  });
}

export function harnessAvailability() {
  return detectHarnesses(undefined, { versions: false }).filter(row => row.supported && (row.installed || row.managed))
    .map(row => ({ harness: row.id, installed: row.installed, configured: row.managed, version: row.version }));
}

export function planHarness(harness: Harness, runtimeDir: string, action: "install" | "uninstall" = "install", interpreter?: string): FileChange {
  if (!harness.supported) throw new Error(`${harness.label} is unsupported on ${process.platform}`);
  const before = fs.existsSync(harness.configPath) ? fs.readFileSync(harness.configPath, "utf8") : null;
  const after = planConfiguration(before ?? "", { client: harness.id, action,
    interpreter: interpreter ?? (action === "install" && harness.id !== "opencode" ? chooseNodeRuntime(runtimeDir) : undefined),
    version: harness.version ?? undefined, serverPath: harnessServerPath(runtimeDir, harness.id) });
  return { filePath: harness.configPath, before, after: action === "uninstall" && before === null ? null : after };
}
