import fs from "node:fs";
import path from "node:path";
import type { TelemetrySample } from "../shared/telemetry-schema.ts";

export type FunnelMilestone = "setup_completed" | "extension_connected" | "first_tool_call" | NonNullable<TelemetrySample["install_age_bucket"]>;

export function claimFunnelMilestone(directory: string, milestone: FunnelMilestone) {
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(path.join(directory, `funnel-${milestone}`), "wx", 0o600));
    return true;
  } catch { return false; }
}

export function firstRunAgeDays(directory: string) {
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, "first-run");
    // The empty file's modification time is the first observed run. Exclusive
    // creation avoids resetting it when setup and browser profiles start together.
    try { fs.closeSync(fs.openSync(file, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return; }
    const { mtimeMs } = fs.statSync(file);
    return Math.floor(Math.max(0, Date.now() - mtimeMs) / 86400000);
  } catch { return undefined; }
}
