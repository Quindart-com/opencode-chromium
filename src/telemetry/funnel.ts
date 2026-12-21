import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { withRuntimeLock } from "../control/state.ts";
import { readJsonIfPresent } from "../shared/node-files.ts";
import { telemetryHarnessTargetSchema,telemetrySampleSchema,type TelemetrySample } from "../shared/telemetry-schema.ts";
import { telemetryPreference } from "./settings.ts";

export const setupMilestones = ["setup_completed", "setup_failed"] as const;
export type FunnelMilestone = typeof setupMilestones[number] | "extension_connected" | "first_tool_call" | NonNullable<TelemetrySample["install_age_bucket"]>;
const pendingSetupSchema = telemetrySampleSchema.pick({ release: true, harness_target: true }).required()
  .extend({ generation: z.string(), setup_stage: telemetrySampleSchema.shape.setup_stage, error_code: telemetrySampleSchema.shape.error_code.optional() });

export function funnelPath(directory: string, milestone: FunnelMilestone) {
  return path.join(directory, `funnel-${milestone}`);
}

export function withFunnelClaim(directory: string, milestone: FunnelMilestone, action: () => void | Promise<void>) {
  return withRuntimeLock(directory, action, `funnel-${milestone}.lock`, 0).catch(() => {});
}

// Read and clean the slot while holding the milestone claim.
export function pendingSetup(file: string, generation: string) {
  const sample = pendingSetupSchema.safeParse(readJsonIfPresent(file)).data;
  if (sample?.generation === generation) return sample;
  fs.rmSync(file, { force: true });
}

export function stageSetup(directory: string, release: string, targets: readonly string[], succeeded: boolean,
  failure?: Pick<TelemetrySample, "setup_stage" | "error_code">) {
  if (!telemetryPreference(directory).enabled) return;
  const harness_target = telemetryHarnessTargetSchema.safeParse(targets.length > 1 ? "multiple" : targets[0] ?? "browser_only").data;
  const key = succeeded ? "setup_completed" : "setup_failed";
  const sent = funnelPath(directory, key), file = sent + ".pending";
  return withFunnelClaim(directory, key, () => {
    const { enabled, generation } = telemetryPreference(directory);
    const sample = pendingSetupSchema.safeParse({ release, harness_target, generation, ...failure });
    if (enabled && sample.success && !fs.existsSync(sent) && !pendingSetup(file, generation)) {
      fs.writeFileSync(file, JSON.stringify(sample.data), { flag: "wx", mode: 0o600 });
    }
  });
}

export function firstRunAgeDays(directory: string) {
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, "first-run");
    // The empty file's modification time is the first observed run. Exclusive
    // creation avoids resetting it when browser profiles start together.
    try { fs.closeSync(fs.openSync(file, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return; }
    const { mtimeMs } = fs.statSync(file);
    return Math.floor(Math.max(0, Date.now() - mtimeMs) / 86400000);
  } catch { return undefined; }
}
