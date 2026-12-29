import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function modelDataDir(kind: "semantic" | "visual" | "onejev", configured: string | undefined) {
  if (configured) return path.resolve(configured);
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, "OpenCodeBrowser", kind);
  }
  return process.env.XDG_CACHE_HOME
    ? path.join(process.env.XDG_CACHE_HOME, "opencode-browser", kind)
    : path.join(os.homedir(), ".cache", "opencode-browser", kind);
}

export async function configureTransformersCache(cacheDir: () => string) {
  const runtime = await import("@huggingface/transformers");
  const directory = cacheDir();
  fs.mkdirSync(directory, { recursive: true });
  runtime.env.cacheDir = directory;
  runtime.env.allowLocalModels = true;
  // Remote model files are only used for first-time downloads. Inference runs locally.
  runtime.env.allowRemoteModels = true;
  return runtime;
}

export function writeModelSettings(filePath: string, cacheDir: string, value: object) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const temp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(temp, filePath);
}
