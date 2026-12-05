import { execFile,execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isFile,readJsonIfPresent,samePath } from "../shared/node-files.ts";
import { chooseNodeRuntime } from "../shared/node-runtime.ts";
import { PRODUCT } from "../shared/product.ts";
import { record } from "../shared/values.ts";

const windows = process.platform === "win32";
const binDirectories = () => (process.env.PATH ?? "").split(path.delimiter).map(value => value.replace(/^"|"$/g, "")).filter(value => path.isAbsolute(value));
function executable(name: string) {
  const binary = windows ? name + ".exe" : name;
  return binDirectories().map(directory => path.join(directory, binary)).find(isFile);
}

export function npmNode(dir = process.env[PRODUCT.runtimeEnvironment]) {
  const managed = dir && path.join(dir, "node", windows ? "node.exe" : "node");
  const node = managed && isFile(managed) ? managed : process.versions.bun ? executable("node") : process.execPath;
  if (!node) throw new Error("Node.js and npm are required for automatic updates");
  return node;
}

export function npmCliFile(dir = process.env[PRODUCT.runtimeEnvironment]) {
  const configured = dir ? record(readJsonIfPresent(path.join(dir, "controller.json"))).npmCli : undefined;
  const candidates = [typeof configured === "string" && path.isAbsolute(configured) ? configured : undefined, process.env.npm_execpath];
  const system = windows ? [path.join(process.env.ProgramFiles ?? "C:\\Program Files", "nodejs")] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
  for (const directory of [path.dirname(process.execPath), ...binDirectories(), ...system]) {
    candidates.push(path.join(directory, "node_modules/npm/bin/npm-cli.js"), path.join(directory, "../lib/node_modules/npm/bin/npm-cli.js"));
    try { candidates.push(fs.realpathSync(path.join(directory, "npm"))); } catch { /* Try the next installation. */ }
  }
  const file = candidates.find(candidate => candidate && path.basename(candidate) === "npm-cli.js" && isFile(candidate));
  if (!file) throw new Error("npm unavailable");
  return file;
}

export async function npmMetadata({ cwd = process.cwd(), env = process.env, dir, automatic = false }: { cwd?: string; env?: NodeJS.ProcessEnv; dir?: string; automatic?: boolean } = {}): Promise<unknown> {
  return new Promise((resolve, reject) => execFile(npmNode(dir), [npmCliFile(dir), "view", `${PRODUCT.packageName}@latest`, "name", "version", "--json",
    ...(automatic ? ["--fetch-retries=0"] : [])],
    // npm startup, authentication and registry metadata can exceed 15 seconds
    // on a healthy installation. The detached update job stays pollable.
    { windowsHide: true, timeout: 60000, maxBuffer: 65536, cwd, env }, (error, stdout) => {
      if (error) reject(Object.assign(new Error("release_unavailable"), { code: "release_unavailable" }));
      else { try { resolve(JSON.parse(stdout)); } catch { reject(Object.assign(new Error("invalid_release"), { code: "invalid_release" })); } }
    }));
}

type GlobalInstall = { manager: "npm"; prefix: string } | { manager: "bun"; prefix: string; bin: string; executable: string };
const npmRoot = (prefix: string) => path.join(prefix, ...(windows ? [] : ["lib"]), "node_modules", PRODUCT.packageName);
const bunRoot = (prefix: string) => path.join(prefix, "node_modules", PRODUCT.packageName);
const installed = (root: string) => readJsonIfPresent(path.join(root, "package.json"))?.name === PRODUCT.packageName;
const bunHome = () => process.env.BUN_INSTALL || path.join(os.homedir(), ".bun");
const bunBinary = () => process.versions.bun ? process.execPath : executable("bun") ??
  path.join(bunHome(), "bin", windows ? "bun.exe" : "bun");

export function globalInstall(root?: string): GlobalInstall | undefined {
  const bunPrefix = path.resolve(process.env.BUN_INSTALL_GLOBAL_DIR || path.join(bunHome(), "install", "global"));
  if (root ? samePath(root, bunRoot(bunPrefix)) : installed(bunRoot(bunPrefix))) {
    const binary = bunBinary();
    let bin = process.env.BUN_INSTALL_BIN || path.join(bunHome(), "bin");
    try { bin = execFileSync(binary, ["pm", "bin", "-g"], { encoding: "utf8", windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim() || bin; }
    catch { /* Use the configured or default bin directory. */ }
    return { manager: "bun", prefix: bunPrefix, bin: path.resolve(bin), executable: binary };
  }
  const prefixes = [...binDirectories().map(bin => windows ? bin : path.dirname(bin)), process.env.npm_config_prefix,
    windows && process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : undefined];
  for (const candidate of prefixes) {
    if (candidate && (root ? samePath(root, npmRoot(candidate)) : installed(npmRoot(candidate)))) return { manager: "npm", prefix: path.resolve(candidate) };
  }
  return undefined;
}

export function globalInstallTarget(dir: string): GlobalInstall | undefined {
  const saved = record(record(readJsonIfPresent(path.join(dir, "controller.json"))).globalInstall);
  const target = typeof saved.prefix === "string" && path.isAbsolute(saved.prefix) ?
    saved.manager === "npm" ? { manager: "npm" as const, prefix: saved.prefix } :
      saved.manager === "bun" && typeof saved.bin === "string" && path.isAbsolute(saved.bin) ? { manager: "bun" as const, prefix: saved.prefix, bin: saved.bin,
        executable: typeof saved.executable === "string" && path.isAbsolute(saved.executable) && isFile(saved.executable) ? saved.executable : bunBinary() } : undefined : undefined;
  return target ?? globalInstall();
}

export function globalPackage(install: GlobalInstall) {
  const root = install.manager === "npm" ? npmRoot(install.prefix) : bunRoot(install.prefix);
  const pkg = readJsonIfPresent(path.join(root, "package.json"));
  return pkg?.name === PRODUCT.packageName ? pkg : null;
}

export function globalInstallCommand(dir: string, specification: string, { install = globalInstallTarget(dir), automatic = false } = {}) {
  if (install?.manager === "bun") {
    const manifest = readJsonIfPresent(path.join(install.prefix, "package.json"));
    // A prefix without its own manifest can make older Bun releases resolve an ancestor project.
    if (!installed(bunRoot(install.prefix)) || typeof record(manifest?.dependencies)[PRODUCT.packageName] !== "string")
      throw Object.assign(new Error("The Bun global prefix no longer contains this installation. Rerun setup from the installed CLI."), { code: "bun_prefix_unavailable" });
    // An explicit package name tells Bun to replace the existing dependency,
    // including when the previous automatic update also used a local archive.
    const target = automatic ? `${PRODUCT.packageName}@file:${windows ? specification.replaceAll("\\", "/") : specification}` : specification;
    return { executable: install.executable, cwd: install.prefix, args: ["add", "--global", "--ignore-scripts", "--exact", target],
      env: { ...process.env, BUN_INSTALL_GLOBAL_DIR: install.prefix, BUN_INSTALL_BIN: install.bin } };
  }
  return { executable: chooseNodeRuntime(dir), args: [npmCliFile(dir), "install", "--global", "--ignore-scripts", "--no-audit", "--no-fund",
    ...(install ? ["--prefix", install.prefix] : []), ...(automatic ? ["--prefer-offline", "--fetch-retries=0"] : []), specification], env: process.env };
}
