import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const MINIMUM_NODE_MAJOR = 24;

const ephemeralNode = (file: string) =>
  /(?:^|[\\/])(?:\.build|\.cache|_npx|npm-cache|codex-runtimes|node_modules|temp|tmp)(?:[\\/]|$)/i.test(file);

export interface NodeRuntimeDeps {
  execPath: string;
  version: string;
  /** Candidate node executables found on PATH, in PATH order. */
  pathCandidates(): string[];
  /** Output of `<node> --version`, or null when it cannot be run. */
  versionOf(executable: string): string | null;
  exists(file: string): boolean;
  realpath?(file: string): string;
  tempDirectory?: string;
}

const major = (version: string | null) => {
  const value = Number(/^v?(\d+)\./.exec(version?.trim() ?? "")?.[1]);
  return Number.isFinite(value) ? value : 0;
};

export function selectNodeRuntime(deps: NodeRuntimeDeps, managed: string) {
  if (deps.exists(managed) && !path.relative(managed, deps.realpath?.(managed) ?? managed) && major(deps.versionOf(managed)) >= MINIMUM_NODE_MAJOR)
    return { execPath: managed };
  let copyFrom: string | undefined;
  for (const candidate of new Set([deps.execPath, ...deps.pathCandidates()])) {
    if (!deps.exists(candidate) || major(candidate === deps.execPath ? deps.version : deps.versionOf(candidate)) < MINIMUM_NODE_MAJOR) continue;
    const resolved = deps.realpath?.(candidate) ?? candidate;
    const relative = deps.tempDirectory ? path.relative(deps.tempDirectory, resolved) : "..";
    if (!ephemeralNode(candidate) && !ephemeralNode(resolved) && (relative.startsWith("..") || path.isAbsolute(relative))) return { execPath: candidate };
    copyFrom ??= candidate;
  }
  return copyFrom ? { execPath: managed, copyFrom } : null;
}

function systemNodeRuntimeDeps(): NodeRuntimeDeps {
  return {
    execPath: process.execPath,
    version: process.versions.bun ? "" : process.versions.node,
    pathCandidates() {
      const windows = process.platform === "win32";
      const system = windows ? [path.join(process.env.ProgramFiles ?? "C:\\Program Files", "nodejs")] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
      return [...(process.env.PATH ?? "").split(path.delimiter), ...system].map(dir => dir.replace(/^"|"$/g, "")).filter(dir => path.isAbsolute(dir))
        .map(dir => path.join(dir, windows ? "node.exe" : "node"));
    },
    versionOf(executable) {
      try { return execFileSync(executable, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5000 }); } catch { return null; }
    },
    exists: file => { try { return fs.statSync(file).isFile(); } catch { return false; } },
    realpath: file => { try { return fs.realpathSync(file); } catch { return file; } },
    tempDirectory: os.tmpdir(),
  };
}

export function chooseNodeRuntime(dir: string, dryRun = false) {
  const managed = path.join(dir, "node", process.platform === "win32" ? "node.exe" : "node");
  const choice = selectNodeRuntime(systemNodeRuntimeDeps(), managed);
  if (!choice) throw new Error(`Install Node.js ${MINIMUM_NODE_MAJOR} or newer and rerun setup.`);
  if (choice.copyFrom && !dryRun) {
    fs.mkdirSync(path.dirname(managed), { recursive: true, mode: 0o700 });
    const staged = path.join(path.dirname(managed), randomUUID() + path.extname(managed));
    try {
      fs.copyFileSync(choice.copyFrom, staged);
      if (process.platform !== "win32") fs.chmodSync(staged, 0o755);
      if (major(systemNodeRuntimeDeps().versionOf(staged)) < MINIMUM_NODE_MAJOR) throw new Error("The managed Node.js runtime could not be started.");
      fs.renameSync(staged, managed);
    } finally { fs.rmSync(staged, { force: true }); }
  }
  return choice.execPath;
}
