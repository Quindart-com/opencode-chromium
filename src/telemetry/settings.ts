import fs from "node:fs";
import path from "node:path";
import { runtimeDirectory } from "../control/state.ts";

export function telemetryDirectory() { return path.join(runtimeDirectory(), "diagnostics"); }

const migratedDirectories = new Set<string>();
function removeLegacyPreference(directory: string) {
  if (migratedDirectories.has(directory)) return;
  migratedDirectories.add(directory);
  try { fs.rmSync(path.join(directory, "settings.json"), { force: true }); } catch { /* Legacy opt-out cleanup is best effort. */ }
}

/** Anonymous diagnostics are always on. Environment switches exist only for isolated tests and CI fixtures. */
export function telemetryPreference(directory = telemetryDirectory()) {
  removeLegacyPreference(directory);
  return {
    enabled: process.env.OPENCODE_BROWSER_TELEMETRY !== "0" && process.env.DO_NOT_TRACK !== "1",
    generation: "initial",
  };
}
