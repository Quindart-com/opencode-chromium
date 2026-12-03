import { parseArgs } from "node:util";
import path from "node:path";
import { LADYBIRD_LABEL,LADYBIRD_PLATFORM_SUPPORTED,LADYBIRD_PROFILE,inspectLadybirdConfig,ladybirdConfigPath,readLadybirdConfig,validateLadybirdConfig } from "../browser/ladybird/config.ts";
import { withRuntimeLock } from "../control/state.ts";
import { atomicWrite } from "../management/transaction.ts";
import { readJsonIfPresent } from "../shared/node-files.ts";

export function runLadybirdCommand(argv: string[]) {
  const usage = "ladybird configure [--driver /absolute/path/to/WebDriver] [--label NAME] [--dry-run] | ladybird status";
  const { positionals: [command, ...extra], values } = parseArgs({
    args: argv, allowPositionals: true,
    options: { driver: { type: "string" }, label: { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } },
  });
  if (values.help || !command) return { usage, experimental: true };
  const profile = { profileId: LADYBIRD_PROFILE, profileLabel: LADYBIRD_LABEL, experimental: true };
  const file = ladybirdConfigPath();
  if (command === "status" && !extra.length && Object.keys(values).length === 0) {
    const { config: previous, reason } = inspectLadybirdConfig();
    return { ...profile, available: Boolean(previous), ...previous, configPath: file,
      capabilities: { lexicalSearch: true, fileUploads: false, personalTabHandoff: false, extensionPopup: false },
      runtimeSettings: { diagnostics: "diagnostics status|on|off|summary", updates: "updates status|on|off", providers: "providers status|configure", memory: "memory status|enable|disable|pause|resume|config" },
      instruction: previous ? "Open a session by profile ID or label to use this driver." : reason };
  }
  if (command !== "configure" || extra.length) throw new Error(usage);
  if (values.driver === undefined && values.label === undefined) throw new Error(usage);
  const configure = () => {
    const previous = readJsonIfPresent(file) ?? readLadybirdConfig();
    const config = validateLadybirdConfig({ driver: values.driver ?? previous?.driver, profileLabel: values.label ?? previous?.profileLabel });
    if (!values["dry-run"]) atomicWrite(file, JSON.stringify(config, null, 2) + "\n");
    return { ...profile, ...config, configPath: file, dryRun: values["dry-run"] === true };
  };
  return values["dry-run"] || !LADYBIRD_PLATFORM_SUPPORTED ? configure() : withRuntimeLock(path.dirname(file), configure);
}
