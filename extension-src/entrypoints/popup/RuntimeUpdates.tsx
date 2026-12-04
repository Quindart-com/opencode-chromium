import { useEffect,useRef,useState } from "react";
import { t } from "../../i18n";
import { browser } from "wxt/browser";
import { versionNotice } from "../../version-status";
import { clearSharedMessages,sendMessage,type NativeStatus } from "./api";
import useLocalAction from "./useLocalAction";
import usePopupQuery from "./usePopupQuery";
import { requiresRuntimeSetup,runtimeSetupCommand } from "../../runtime-update";
import RuntimeSetup, { useRuntimeSetupCopy } from "./RuntimeSetup";

type Component = { component: string; version: string | null; state: string; label?: string };
type Updates = { supported: boolean; controllerSupported?: boolean; enabled: boolean; state?: string; targetVersion?: string; installedVersion?: string; stagedVersion?: string; loadedVersions?: string[]; blockerCount?: number; reason?: string;
  desired?: { version: string }; fallback?: { version: string } | null; staged?: { version: string } | null; components?: Component[] };
const componentNames: Record<string, string> = { extension: "componentExtension", "global-cli": "componentCli", controller: "componentController", "desired-runtime": "componentDesired", "active-worker": "componentWorker", "harness-adapter": "componentAdapter" };
const componentStates: Record<string, string> = { current: "componentCurrent", draining: "componentDraining", approval_required: "componentApproval", failed: "componentFailed" };
const labels: Record<string, string> = {
  waiting: t("runtimeScheduled"),
  downloading: t("runtimeDownloading"),
  staged: t("runtimeStaged"),
  activating: t("runtimeActivating"),
  reconnect_required: t("runtimeReconnectRequired"),
  ready: t("runtimeInstalled"),
  retry: t("runtimeDeferred"),
  draining: t("runtimeDraining"),
  approval_required: t("runtimeApprovalRequired"),
  bridge_required: t("bridgeRequired"),
};

async function installRuntime(local: ReturnType<typeof useLocalAction>, state?: string) {
  const approvalRequired = state === "approval_required" || local.action?.code === "major_approval_required";
  if (approvalRequired && !window.confirm(t("majorUpgradeConfirm"))) return;
  await local.start("INSTALL_RUNTIME_UPDATE", approvalRequired ? { approvedMajor: true } : {});
}

export default function RuntimeUpdates() {
  const local = useLocalAction();
  const [updates, setUpdates] = useState<Updates | null>(null);
  const [message, setMessage] = useState("");
  const [loadError, setLoadError] = useState(false), [refreshRequest, setRefreshRequest] = useState(0);
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null);
  const busy = pendingEnabled !== null;
  const saving = useRef(false), revision = useRef(0);
  useEffect(() => {
    let disposed = false;
    async function refresh() {
      if (saving.current) return;
      const observed = revision.current;
      try {
        const response = await sendMessage<{ result?: Updates; error?: string }>({ type: "GET_RUNTIME_UPDATES" });
        if (disposed || saving.current || observed !== revision.current) return;
        if (response?.result && !response.error) {
          setUpdates(response.result);
          setLoadError(false);
        } else setLoadError(true);
      } catch { if (!disposed && observed === revision.current) setLoadError(true); }
    }
    void refresh(); const timer = window.setInterval(() => void refresh(), 10000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [local.action?.state, refreshRequest]);
  async function configure(enabled: boolean) {
    if (saving.current || !updates?.supported || updates.enabled === enabled) return;
    saving.current = true; revision.current++;
    setPendingEnabled(enabled);
    try {
      const response = await sendMessage<{ result?: { enabled?: boolean; supported?: boolean }; error?: string }>({ type: "SET_RUNTIME_UPDATES", enabled });
      if (response?.error || response?.result?.enabled !== enabled || response.result.supported === false) {
        setMessage(t("saveTryAgain"));
        return;
      }
      // The save reply confirms the preference. Only the status read has component inventory.
      setUpdates(current => current && { ...current, enabled });
      setMessage(t("updatePrefSaved"));
      clearSharedMessages();
      setRefreshRequest(value => value + 1);
    } catch { setMessage(t("runtimeSaveFail")); }
    finally { saving.current = false; revision.current++; setPendingEnabled(null); }
  }
  const desiredVersion = updates?.desired?.version ?? updates?.installedVersion ?? t("memoryUnknown");
  const activeVersions = updates?.components?.filter(item => item.component === "active-worker").map(item => item.version).filter((value): value is string => !!value) ?? updates?.loadedVersions ?? [];
  const needsSetup = requiresRuntimeSetup(updates) || requiresRuntimeSetup(local.action);
  return <section className="card" aria-labelledby="runtime-updates-title">
    <h2 id="runtime-updates-title">{t("updates")}</h2>
    {!needsSetup && <p className="update-summary" role="status">{t(loadError ? "runtimeReconnect" : !updates ? "checking" : !updates.enabled ? "updatesOff" : updates.state === "ready" ? "componentCurrent" : "updates")}</p>}
    {updates && <label className="checkbox-row screenshot-preference"><input type="checkbox" checked={pendingEnabled ?? updates.enabled ?? false} aria-busy={busy} disabled={busy || !updates.supported} onChange={event => void configure(event.target.checked)} /><span>{t("keepUpdated")}<small className="help-note">{t("runtimeUpdateHelp")}</small></span></label>}
    {!needsSetup && <p className="help-note">{updates?.supported ? !updates.enabled ? t("updatesOff") : labels[updates.state ?? ""] ?? t("updateChecks") : t(loadError ? "runtimeReconnect" : !updates ? "checking" : "updateOnce")}</p>}
    <p role="status" className="feedback runtime-preference-feedback">{busy ? t("profileSaving") : message}</p>
    {loadError && <button className="text-button" type="button" onClick={() => setRefreshRequest(value => value + 1)}>{t("retry")}</button>}
    {updates?.supported && <p className="help-note">{t("runtimeVersions", [desiredVersion, activeVersions.join(", ") || t("noWorkers")])}{(updates.staged?.version ?? updates.stagedVersion) ? " " + t("runtimeDownloaded", updates.staged?.version ?? updates.stagedVersion ?? "") : ""}{updates.blockerCount ? " " + t("runtimeWaiting", String(updates.blockerCount)) : ""}</p>}
    {!!updates?.components?.length && <><h3>{t("installedComponents")}</h3><ul className="runtime-components">{updates.components.map((component, index) => <li key={`${component.component}-${component.label ?? index}`}><span>{t(componentNames[component.component] ?? "runtimeVersionLabel")}{component.component === "harness-adapter" && component.label ? " · " + component.label : ""}</span><strong>{component.version ?? t("memoryUnknown")}</strong><small>{t(componentStates[component.state] ?? "memoryUnknown")}</small></li>)}</ul></>}
    {needsSetup ? <RuntimeSetup /> : <button type="button" className="button button-primary" disabled={busy || local.working || !updates?.supported} onClick={() => void installRuntime(local, updates?.state)}>{t(local.working ? "actionUpdating" : "checkInstallUpdates")}</button>}
    {local.feedback && <p role="status" className={"action-feedback " + (local.error || local.action?.state === "failed" ? "is-error" : local.action?.state === "waiting" ? "is-waiting" : "")}>{local.feedback}</p>}
    <a className="release-notes-link" href="https://quindart-com.github.io/opencode-chromium/updates/" target="_blank" rel="noopener noreferrer">{t("whatsNew")}</a>
  </section>;
}

export function VersionNotice({ status, inUpdates = false }: { status: NativeStatus; inUpdates?: boolean }) {
  const extension = browser.runtime.getManifest().version;
  const notice = versionNotice(extension, status);
  const [dismissed, setDismissed] = useState<string | null>(null), [feedback, setFeedback] = useState("");
  const local = useLocalAction();
  const clipboard = useRuntimeSetupCopy();
  const snoozed = notice?.snoozed || dismissed === notice?.key;
  const visible = !!notice && (inUpdates || !snoozed);
  const updates = usePopupQuery<Updates>("GET_RUNTIME_UPDATES", "result", visible && notice.kind !== "extension");
  const needsSetup = requiresRuntimeSetup(updates.data) || requiresRuntimeSetup(local.action);
  if (!visible) return null;
  return <aside className="card version-notice" aria-label={t("versionNotice")}>
    <h2>{notice.kind === "extension" ? t("versionBehind") : t("updateTools")}</h2>
    <p className="help-note">{t("extensionLabel")} {extension} · {t("localHost")} {notice.host ?? t("memoryUnknown")}</p>
    {notice.kind === "extension" ? <><p>{t("storeAutoUpdate")}</p><a href="https://quindart-com.github.io/opencode-chromium/updates/" target="_blank" rel="noopener noreferrer">{t("whatsNew")}</a></> :
      needsSetup && !inUpdates ? <RuntimeSetup /> : <p>{t(needsSetup ? "runtimeSetupHelp" : "updateAutomaticHelp")}</p>}
    <div className="version-notice-actions">
      {!inUpdates && notice.kind !== "extension" && !needsSetup && <>
        <button type="button" className="button button-primary" disabled={updates.state === "loading" || local.working}
          onClick={() => void installRuntime(local, updates.data?.state)}>{t(local.working ? "actionUpdating" : "checkInstallUpdates")}</button>
        <button type="button" className="button" onClick={() => void clipboard.copy()}>{t("copySetup")}</button>
      </>}
      {!snoozed && <button type="button" className="text-button" disabled={local.working} onClick={() => void sendMessage<{ ok: boolean }>({ type: "SNOOZE_VERSION_NOTICE" }).then(response => { if (response.ok) setDismissed(notice.key); else setFeedback(t("reminderFail")); }, () => setFeedback(t("reminderFail")))}>{t("remindWeek")}</button>}
    </div>
    {!needsSetup && clipboard.feedback && <p role="status" className="action-feedback">{clipboard.feedback}</p>}
    {!needsSetup && clipboard.state === "failed" && <code className="update-command">{runtimeSetupCommand}</code>}
    {local.feedback && <p role="status" className={local.error || local.action?.state === "failed" ? "action-feedback is-error" : "action-feedback"}>{local.feedback}</p>}
    {feedback && <p role="status" className="action-feedback ">{feedback}</p>}
  </aside>;
}
