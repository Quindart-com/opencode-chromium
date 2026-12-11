import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTelemetry } from "../../native-host/src/telemetry/index.ts";
import { PLUGIN_VERSION } from "../core/versions.ts";
import { telemetryHarnessTargetSchema } from "../shared/telemetry-schema.ts";
import { telemetryPreference } from "./settings.ts";

const entry = fileURLToPath(import.meta.url);

export function reportSetup(directory: string, targets: readonly string[], succeeded: boolean) {
  const { enabled, generation } = telemetryPreference(directory);
  if (!enabled) return;
  const target = telemetryHarnessTargetSchema.safeParse(targets.length > 1 ? "multiple" : targets[0] ?? "browser_only").data;
  if (!target) return;
  try {
    // The CLI can exit immediately. The worker reports only the setup result,
    // independently of whether a browser has ever connected.
    const child = spawn(process.execPath, [entry, "--report", directory, generation, target, succeeded ? "success" : "failure"],
      { detached: true, windowsHide: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch { /* Setup works without diagnostics. */ }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(entry) && process.argv[2] === "--report") {
  const [, , , directory, generation, target, outcome] = process.argv;
  const harness = telemetryHarnessTargetSchema.safeParse(target).data;
  if (directory && harness && (outcome === "success" || outcome === "failure")) {
    const preference = telemetryPreference(directory);
    if (preference.enabled && preference.generation === generation) {
      const telemetry = createTelemetry({ directory, environment: () => ({}), allowed: async () => true });
      telemetry.recordSetup(PLUGIN_VERSION, harness, outcome === "success");
      void telemetry.close();
    }
  }
}
