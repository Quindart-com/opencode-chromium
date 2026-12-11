import { browserRequest,closeBrowserClients,listBrowserProfiles } from "../browser/client.ts";
import { participants,reapParticipants } from "../control/leases.ts";
import { record } from "../shared/values.ts";
import { runtimeDir } from "./native-host.ts";

type DoctorCheck = { name: string; ok: boolean; code?: string; next?: string };
const reconnect = "Open OpenCode Browser in the intended profile and choose Retry, then rerun doctor.";

export function formatDoctorResult({ ok, checks }: { ok: boolean; checks: DoctorCheck[] }) {
  if (ok) return "Browser connection checks passed.";
  return ["Browser connection checks found issues.", ...checks.filter(check => !check.ok).map(check =>
    `${check.name}${check.code ? ` (${check.code})` : ""} — ${check.next ?? "Run doctor --json for the check details."}`)].join("\n");
}

/** Probe the actual extension, not just the host's cached connected indicator. */
export async function connectionDoctor({ profileId, repairRuntime = false }: { profileId?: string; repairRuntime?: boolean } = {}) {
  let removed = 0;
  const checks: DoctorCheck[] = [];
  try {
    if (repairRuntime) {
      const before = participants(runtimeDir()).length;
      reapParticipants(runtimeDir());
      removed = before - participants(runtimeDir()).length;
    }
    const profiles = await listBrowserProfiles({ fresh: true, timeoutMs: 1500 });
    const selected = profileId ? profiles.filter(profile => profile.profileId === profileId) : profiles;
    if (!selected.length) checks.push({ name: "browser-host", ok: false, code: "NO_BROWSER_PROFILE", next: profileId ? reconnect :
      "Install or enable OpenCode Browser in an open profile and follow the popup setup guide if the bridge stays disconnected." });
    await Promise.all(selected.map(async profile => {
      try {
        const reply = record(await browserRequest("getUserTabs", {}, { profileId: profile.profileId, timeoutMs: 2000, recover: false }));
        if (Array.isArray(reply.tabs)) { checks.push({ name: "extension-response", ok: true }); return; }
      } catch { /* Both errors and invalid replies need a reconnect. */ }
      checks.push({ name: "extension-response", ok: false, code: "EXTENSION_UNRESPONSIVE", next: reconnect });
    }));
  } catch (error) {
    const code = String(record(error).code ?? "CONNECTION_FAILED");
    checks.push({ name: "browser-host", ok: false, code, next: code === "BROWSER_HOST_ACCESS_DENIED" ?
      "Run doctor from a local terminal under the same account as the browser." : reconnect });
  } finally { closeBrowserClients(); }
  return { ok: checks.length > 0 && checks.every(check => check.ok), removed, checks };
}
