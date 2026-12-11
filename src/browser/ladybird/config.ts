import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrowserRuntimeError } from "../../core/errors.ts";
import type { BrowserContext } from "../../core/tool-definition.ts";
import { readJsonIfPresent } from "../../shared/node-files.ts";
import { PRODUCT } from "../../shared/product.ts";
import { normalizeProfileLabel,record } from "../../shared/values.ts";

export const LADYBIRD_PROFILE = "ladybird";
export const LADYBIRD_LABEL = "Ladybird (Experimental)";
export const LADYBIRD_PLATFORM_SUPPORTED = process.platform === "linux" || (process.platform === "darwin" && process.arch === "arm64");

export function unsupportedLadybird(feature: string) {
  return new BrowserRuntimeError(LADYBIRD_LABEL + " does not support " + feature + ".", { code: "UNSUPPORTED_CAPABILITY" });
}

export function assertLadybirdPolicy(context: BrowserContext) {
  if (context.urlPolicy?.allowedOrigins.length || context.urlPolicy?.blockedOrigins.length) {
    throw unsupportedLadybird("sessions with origin rules because WebDriver cannot enforce them across redirects");
  }
}

export interface LadybirdConfig {
  driver: string;
  profileLabel?: string;
}

export function ladybirdConfigPath() {
  const configured = process.env[PRODUCT.runtimeEnvironment];
  const directory = configured ? path.resolve(configured) : path.join(os.homedir(), ".config", "opencode", "browser");
  return path.join(directory, "ladybird.json");
}

export function validateLadybirdConfig(input: unknown): LadybirdConfig {
  if (!LADYBIRD_PLATFORM_SUPPORTED) {
    throw new Error("Ladybird support is available on Linux and Apple silicon macOS.");
  }
  const { driver, profileLabel } = record(input);
  if (typeof driver !== "string" || !path.posix.isAbsolute(driver) || [...driver].some(char => char.charCodeAt(0) < 32)) {
    throw new Error("Provide the absolute path to Ladybird's WebDriver executable.");
  }
  try {
    fs.accessSync(driver, fs.constants.X_OK);
    if (!fs.statSync(driver).isFile()) throw new Error();
  } catch { throw new Error("Ladybird WebDriver is missing or not executable at " + driver + ". Use ladybird configure --driver with its executable path."); }
  if (profileLabel != null && typeof profileLabel !== "string") throw new Error("Ladybird profile label must be text.");
  const label = normalizeProfileLabel(profileLabel);
  return { driver, ...(label ? { profileLabel: label } : {}) };
}

export function inspectLadybirdConfig(): { config: LadybirdConfig | null; reason?: string } {
  try {
    const file = ladybirdConfigPath();
    const defaults = { driver: process.platform === "linux"
      ? ["/opt/ladybird/bin/ladybird-driver", "/opt/ladybird/bin/WebDriver"].find(path => fs.existsSync(path)) ?? "/opt/ladybird/bin/ladybird-driver" : "/Applications/Ladybird.app/Contents/MacOS/WebDriver" };
    const config = validateLadybirdConfig(fs.existsSync(file) ? readJsonIfPresent(file) : defaults);
    return { config };
  } catch (error) { return { config: null, reason: error instanceof Error ? error.message : "Ladybird WebDriver is unavailable." }; }
}

export function readLadybirdConfig(): LadybirdConfig | null {
  return LADYBIRD_PLATFORM_SUPPORTED ? inspectLadybirdConfig().config : null;
}
