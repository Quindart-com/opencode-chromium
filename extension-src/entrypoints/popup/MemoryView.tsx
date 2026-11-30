import { useCallback,useEffect,useMemo,useRef,useState,type RefObject } from "react";
import { browser } from "wxt/browser";
import { useMemoryStatus } from "./memoryStatusStore";
import { t } from "../../i18n";
import { errorMessage,formatBytes,MB,memoryCall,sendMessage,type MemoryStatus } from "./api";
import Icon from "./Icon";
import { siteSettingsChanged, useSiteStatus } from "./SiteSettings";

const EMPTY_COUNTS: MemoryStatus["counts"] = {
  signatures: 0,
  chains: 0,
  failure_contexts: 0,
  confirmed_total: 0,
  failed_total: 0,
};

// Replay is skipped silently by design, so the dashboard has to name the
// reason: "replay success —" and "replays 0" are indistinguishable from a
// feature that is simply not wired up. Legacy reasons from older hosts stay
// mapped so historical rows keep reading correctly.
const REPLAY_SKIP_LABELS: Record<string, string> = {
  below_similarity: t("skipNoMatch"),
  below_confidence: t("skipNoMatch"),
  negative_lesson: t("skipPriorFailure"),
  step_count_mismatch: t("skipSteps"),
  recipe_mismatch: t("skipRecipe"),
  hostname_mismatch: t("skipSite"),
  action_mismatch: t("skipActions"),
  target_mismatch: t("skipTargets"),
  missing_runtime_value: t("skipValue"),
  missing_runtime_url: t("skipUrl"),
  approval_required: t("skipApproval"),
};

function dominantSkipReason(reasons: Record<string, number> | undefined): [string, number] | null {
  if (!reasons) return null;
  let best: [string, number] | null = null;
  for (const [reason, count] of Object.entries(reasons)) {
    if (!best || count > best[1]) best = [reason, count];
  }
  return best;
}

function MemoryChart({ daily }: { daily: MemoryStatus["recent_daily"] }): React.JSX.Element | null {
  const days = (Array.isArray(daily) ? daily : []).slice(-14);
  if (days.length === 0 || !days.some((day) => day.confirmed + day.failed > 0)) return null;

  const width = 320;
  const height = 64;
  const pad = 14;
  const maxValue = Math.max(1, ...days.map((day) => day.confirmed + day.failed));
  const plotWidth = width - pad * 2;
  const plotHeight = height - pad;
  const barWidth = Math.min(12, (plotWidth / Math.max(1, days.length)) * 0.6);

  return (
    <div className="memory-chart" aria-label={t("chartLabel")}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img">
        {days.map((day, index) => {
          const x = pad + (index / Math.max(1, days.length - 1)) * plotWidth;
          const failed = (day.failed / maxValue) * plotHeight;
          const confirmed = (day.confirmed / maxValue) * plotHeight;
          return (
            <g key={`${index}-${day.confirmed}-${day.failed}`}>
              {day.failed > 0 && (
                <rect x={x - barWidth / 2} y={pad + plotHeight - failed} width={barWidth} height={failed} fill="var(--bad)" opacity="0.7" />
              )}
              {day.confirmed > 0 && (
                <rect x={x - barWidth / 2} y={pad + plotHeight - failed - confirmed} width={barWidth} height={confirmed} fill="var(--ok)" rx="1" />
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export default function MemoryView({ view = "overview", onView, viewButtonRef, onDetails, available = true, onRetry }: { view?: "overview" | "statistics" | "settings" | "toggle" | "summary" | "storage-summary"; onView?: () => void; viewButtonRef?: RefObject<HTMLButtonElement | null>; onDetails?: (open: boolean) => void; available?: boolean; onRetry?: () => void }): React.JSX.Element {
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryFeedback, setMemoryFeedback] = useState("");
  const [quotaValue, setQuotaValue] = useState(100);
  const [purgeDays, setPurgeDays] = useState(7);
  const [scope, setScope] = useState("current");
  const [selectedProfiles, setSelectedProfiles] = useState<string[]>([]);
  const dirty = useRef({ quota: false, purge: false });
  const quotaTimer = useRef<number | null>(null);
  // One shared poller per scope: several MemoryView instances never multiply requests.
  const shared = useMemoryStatus({ scope, selectedProfiles }, available);
  const { status, profiles, refresh: refreshMemory } = shared;
  const loadError = available ? shared.error : "";
  const showPreference = view === "toggle" || view === "settings";
  const site = useSiteStatus(showPreference && available);
  const [lastKnown, setLastKnown] = useState<boolean | null>(null);
  const observed = available ? status?.enabled : undefined;
  useEffect(() => {
    let active = true;
    if (!showPreference) return;
    if (typeof observed === "boolean") {
      setLastKnown(observed);
      void browser.storage.local.set({ lastKnownActionMemory: observed }).catch(() => {});
    } else {
      void browser.storage.local.get("lastKnownActionMemory").then(value => {
        if (active && typeof value.lastKnownActionMemory === "boolean") setLastKnown(value.lastKnownActionMemory);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [showPreference, observed]);

  useEffect(() => {
    if (!status) return;
    if (!dirty.current.quota) setQuotaValue(Math.round(status.quota_bytes / MB));
    if (!dirty.current.purge) setPurgeDays(status.purge_days);
  }, [status]);

  useEffect(() => () => {
    if (quotaTimer.current !== null) window.clearTimeout(quotaTimer.current);
  }, []);

  const runMemoryAction = useCallback(async (method: string, successText: string, params: object = {}) => {
    if (memoryBusy) return;
    setMemoryBusy(true);
    try {
      if (method === "memory.enable" && "consentScope" in params) {
        const reply = await sendMessage<{ result?: unknown; error?: string }>({ type: "ENABLE_MEMORY_WITH_PATTERNS", params });
        if (!reply || reply.error || reply.result === undefined) throw Error(reply?.error ?? t("siteSettingsSaveFail"));
      } else await memoryCall(method, params);
      if (method === "memory.enable" || method === "memory.disable") siteSettingsChanged();
      setMemoryFeedback(successText);
    } catch (error) {
      setMemoryFeedback(errorMessage(error));
    } finally {
      setMemoryBusy(false);
      await refreshMemory();
    }
  }, [memoryBusy, refreshMemory]);

  const updateConfig = useCallback(async (params: object, successText: string) => {
    setMemoryBusy(true);
    try {
      await memoryCall("memory.configure", params);
      dirty.current = { quota: false, purge: false };
      setMemoryFeedback(successText);
    } catch (error) {
      setMemoryFeedback(errorMessage(error));
    } finally {
      setMemoryBusy(false);
      await refreshMemory();
    }
  }, [refreshMemory]);

  const queueQuotaUpdate = (value: number) => {
    dirty.current.quota = true;
    setQuotaValue(value);
    if (quotaTimer.current !== null) window.clearTimeout(quotaTimer.current);
    quotaTimer.current = window.setTimeout(() => {
      void updateConfig({ quota_bytes: value * MB }, t("dbLimitSet", formatBytes(value * MB)));
    }, 300);
  };

  const counts = status?.counts ?? EMPTY_COUNTS;
  const usage = status?.usage;
  const v2Actions = counts.actions_v2 ?? counts.signatures;
  const v2Chains = counts.chains_v2 ?? counts.chains;
  const unindexed = (counts.unindexed_actions ?? 0) + (counts.unindexed_chains ?? 0);
  const indexed = Math.max(0, v2Actions + v2Chains - unindexed);
  const replayRate = usage?.replay_success_rate ?? null;
  const replayAttempts = usage?.replay_attempts ?? 0;
  const quotaBytes = status?.quota_bytes ?? 100 * MB;
  const bytesUsed = status?.bytes_used ?? 0;
  const quotaFill = Math.min(100, (bytesUsed / Math.max(1, quotaBytes)) * 100);
  const enabled = status?.enabled === true;
  // Turning Action Memory on beside this note is the agreement to share task patterns.
  // Profiles that already chose a sharing setting keep it.
  const askSharing = Boolean(site?.consentScope && site.patternSharingSupported && !site.patternChoice && !enabled);
  const sharingNote = askSharing || (site?.configured && site.sharing) ? ` ${t("memorySharesPatterns")}` : "";
  const toggleMemory = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!event.nativeEvent.isTrusted || !status || !available) return;
    void runMemoryAction(enabled ? "memory.disable" : "memory.enable", t(enabled ? "memoryDisabled" : "memoryEnabled"), askSharing ? { consentScope: site?.consentScope } : {});
  };
  const powerUser = status?.power_user === true;
  const executions = counts.executions_v2 ?? 0;
  const negativeActions = counts.negative_actions_v2 ?? 0;
  const stateLine = status
    ? enabled
      ? t("memoryCounts", [String(v2Actions), String(v2Chains)])
      : t("enableStartMemory")
    : t("memoryStateChecking");

  const stats = useMemo(() => [
    ["memory-success", replayRate === null ? "—" : `${replayRate}%`, t("replaySuccess")],
    ["memory-actions", v2Actions, t("uniqueActions")],
    ["memory-chains", v2Chains, t("recipes")],
    ["memory-replays", replayAttempts, t("replays")],
    ["memory-steps-reused", usage?.steps_reused ?? 0, t("stepsReused")],
  ] as const, [v2Actions, v2Chains, replayRate, replayAttempts, usage?.steps_reused]);

  const secondaryStats = useMemo(() => [
    ["memory-executions", executions, t("executions")],
    ["memory-negatives", negativeActions, t("negativeLessons")],
    ["memory-indexed", indexed, t("indexed")],
    ["memory-awaiting", unindexed, unindexed === 1 ? t("awaitingIndex") : t("awaitingIndex")],
  ] as const, [executions, negativeActions, indexed, unindexed]);

  const healthLine = useMemo(() => {
    if (!status) return "";
    if (status.health === "embedding_errors") return t("embeddingErrors", status.last_embedding_error ?? t("modelUnknown"));
    if (unindexed > 0) return t("memoryIndexPending", [String(indexed), String(unindexed)]);
    return t("memoryIndexReady", String(indexed));
  }, [status, indexed, unindexed]);

  const replayLine = useMemo(() => {
    if (!status || !enabled) return "";
    const skipped = usage?.replay_rejections ?? usage?.replay_fallbacks ?? 0;
    if (skipped > 0) {
      const dominant = dominantSkipReason(usage?.replay_rejections_by_reason);
      if (!dominant) return t("skipCount", String(skipped));
      const label = REPLAY_SKIP_LABELS[dominant[0]] ?? dominant[0];
      return t("skipCountReason", [String(skipped), label, String(dominant[1])]);
    }
    if (replayAttempts === 0 && v2Chains > 0) return t("replayNotAttempted");
    return "";
  }, [status, enabled, usage?.replay_fallbacks, usage?.replay_rejections, usage?.replay_rejections_by_reason, replayAttempts, v2Chains]);

  const metrics = <dl className="memory-primary-metrics">
          {[["memory-actions", v2Actions, t("savedActions")], ["memory-chains", v2Chains, t("recipes")], ["memory-replays", replayAttempts, t("replays")], ["memory-success", replayRate === null ? "—" : `${replayRate}%`, t("replaySuccess")]].map(([id, value, label]) => <div key={id}><dt>{label}</dt><dd id={String(id)}>{status ? value : "—"}</dd></div>)}
        </dl>;
  if (view === "summary") return <button id="open-activity" ref={viewButtonRef} className="setting-row home-link home-memory" type="button" onClick={onView}><span><strong>{t("activityMemory")}</strong><small>{!available || loadError ? t("historyUnavailable") : !status ? t("memoryChecking") : v2Actions ? t("memoryCounts", [String(v2Actions), String(v2Chains)]) : t("noSavedActions")}</small></span><Icon name="chevron-right" size={14} /></button>;
  if (view === "toggle" && !available) return <section className="setting-row memory-toggle-row"><div><h2>{t("actionMemory")}</h2><small>{typeof lastKnown === "boolean" && t("lastKnownSetting", t(lastKnown ? "onLabel" : "offLabel")) + " · "}{t("settingsOffline")}</small></div></section>;
  if (view === "toggle") return <section className="setting-row memory-toggle-row"><div><h2>{t("actionMemory")}</h2><small>{t("saveActionsLocally")}{sharingNote}</small></div><button id="memory-enabled" type="button" role="switch" aria-checked={status ? enabled : "mixed"} aria-label={t("actionMemory")} className={`switch${enabled ? " on" : ""}`} disabled={!available || !status || memoryBusy} onClick={toggleMemory}><span /></button>{(loadError || memoryFeedback) && <p role="status">{loadError ? <>{t("memoryUnavailable")} <button className="text-button" onClick={() => void refreshMemory()}>{t("retry")}</button></> : memoryFeedback}</p>}</section>;

  if (view === "storage-summary") return <button id="open-storage" className="setting-row" type="button" onClick={onView}><span><strong>{t("storageCleanup")}</strong><small>{loadError ? t("memoryUnavailable") : status ? t("storageSummary", [formatBytes(quotaBytes), String(status.purge_days)]) : t("memoryChecking")}</small></span><Icon name="chevron-right" /></button>;

  return (
    <section id="view-memory" className="view">
      {view === "settings" ? <>
      <div className="card memory-card memory-control-card">
        <div className="memory-head">
          <div>
            <h2>{t("actionMemory")}</h2>
            <span className="memory-state-line">{t("memoryDescription")}{sharingNote}</span>
          </div>
          <button id="memory-enabled" type="button" role="switch" aria-checked={status ? enabled : "mixed"} aria-label={t("actionMemory")} className={`switch${enabled ? " on" : ""}`} disabled={!available || !status || memoryBusy} onClick={toggleMemory}><span /></button>
        </div>
        <span id="memory-state-line" className="visually-hidden" aria-live="polite">{stateLine}</span>
      </div>

      <details open className="card memory-card memory-settings-details">
        <summary id="quota-heading">{t("storageLimit")}</summary>
        <div className="memory-head">
          <div>
            <span id="quota-caption" className="memory-state-line">
              {powerUser ? t("expandedEnabled") : t("standardLimit")}
            </span>
          </div>
          <span id="quota-now" className="quota-now">{formatBytes(quotaBytes)}</span>
        </div>
        <input
          id="quota-slider"
          aria-labelledby="quota-heading"
          aria-describedby="quota-caption quota-now"
          className="quota-slider"
          type="range"
          min="100"
          max="10240"
          step="100"
          value={quotaValue}
          disabled={!status || memoryBusy || !powerUser}
          onChange={(event) => queueQuotaUpdate(Number(event.target.value))}
        />
        <div className="quota-scale"><span>100 MB</span><span>2.5 GB</span><span>5 GB</span><span>10 GB</span></div>
        <label className="checkbox-row power-row">
          <input id="power-user" type="checkbox" checked={powerUser} disabled={!status || memoryBusy} onChange={(event) => void updateConfig({ power_user: event.target.checked }, event.target.checked ? t("storageExpanded") : t("storageStandard"))} />
          <span>{t("expandedStorage")}</span>
        </label>
        {powerUser && <p id="power-note" className="help-note">{t("expandedStorageHelp")}</p>}
        <div className="quota-track"><div id="quota-fill" className="quota-fill" style={{ width: `${quotaFill}%` }} /></div>
        <p id="quota-usage" className="help-note">{t("quotaUsage", [formatBytes(bytesUsed), formatBytes(quotaBytes)])}</p>
      </details>

      <details open className="card memory-card memory-settings-details">
        <summary>{t("cleanup")}</summary>
        <div className="memory-head">
          <div>
            <span className="memory-state-line">{t("cleanupHelp")}</span>
          </div>
        </div>
        <div className="memory-actions">
          <label className="purge-label" htmlFor="purge-days">{t("removeAfter")}</label>
          <input id="purge-days" className="purge-days" type="number" min="1" max="365" value={purgeDays} disabled={!status || memoryBusy} onChange={(event) => { dirty.current.purge = true; setPurgeDays(Number(event.target.value)); }} onBlur={() => {
            if (Number.isInteger(purgeDays) && purgeDays >= 1 && purgeDays <= 365) void updateConfig({ purge_days: purgeDays }, t("purgeAfter", String(purgeDays)));
            else setMemoryFeedback(t("purgeInvalid"));
          }} />
          <span className="purge-unit">{t("days")}</span>
          <button id="prune-now" className="button" type="button" disabled={!status || memoryBusy} onClick={() => void runMemoryAction("memory.prune", t("cleanupComplete"))}>{t("cleanupNow")}</button>
        </div>
      </details>

      </> : <div className="card memory-card">
        <div className="section-heading"><h2>{t("actionMemory")}</h2><span className="memory-location">{t(available && !loadError ? "onDevice" : "memoryUnavailableShort")}</span></div>
        {view !== "statistics" && metrics}
        {available ? view === "statistics" ? <div className="usage-details">
        <label className="field-label" htmlFor="statistics-scope">{t("showActivity")}</label>
        <select id="statistics-scope" value={scope} disabled={!profiles || !status?.capabilities?.profileStatistics} onChange={(event) => { setScope(event.target.value); }}>
          <option value="current">{t("thisProfile")}</option>
          <option value="all">{t("allProfiles")}</option>
          <option value="selected">{t("selectedProfiles")}</option>
          <option value="unknown">{t("oldActivity")}</option>
        </select>
        {scope === "selected" ? <fieldset className="profile-options"><legend>{t("profilesInclude")}</legend>{profiles?.profiles.map((profile, index) => <label className="checkbox-row" key={profile.profileId}><input type="checkbox" checked={selectedProfiles.includes(profile.profileId)} onChange={(event) => { setSelectedProfiles((previous) => event.target.checked ? [...previous, profile.profileId] : previous.filter((id) => id !== profile.profileId)); }} />{profile.profileLabel || profile.browserName || t("profileNumber", String(index + 1))}{profile.profileId === profiles.currentProfileId ? t("thisProfileSuffix") : ""}</label>)}</fieldset> : null}
        <p className="help-note">{!status ? t("loadingStats") : !status.capabilities?.profileStatistics || !profiles ? t("hostTotals") : scope === "current" ? t("currentProfileValue", profiles.profiles.find((item) => item.profileId === profiles.currentProfileId)?.profileLabel || t("currentBrowserProfile")) : scope === "selected" ? t("selectedCount", String(selectedProfiles.length)) : scope === "unknown" ? t("oldHistory") : t("allHistory")}</p>
        {metrics}
        <dl className="decision-usage memory-usage">
          {[stats[4]!, ...secondaryStats].map(([id, value, label]) => <div key={id}><dt>{label}</dt><dd id={id}>{status ? value : "—"}</dd></div>)}
        </dl>
        <p id="memory-health" className="help-note">{healthLine}</p>
        {replayLine ? <p id="memory-replay-note" className="help-note">{replayLine}</p> : null}
        <MemoryChart daily={status?.recent_daily} />
        <p className="help-note">{status?.observedAt ? t("statsUpdated", new Date(status.observedAt).toLocaleTimeString()) : t("waitingStats")}</p>
        </div> : <button id="open-statistics" className="setting-row route-row" type="button" onClick={() => onDetails?.(true)}>{t("moreStatistics")}<Icon name="chevron-right" size={14} /></button> : <button id="retry-activity" className="setting-row" type="button" onClick={onRetry}><span>{t("retryConnection")}</span><Icon name="chevron-right" /></button>}
        <div className="activity-footer"><p>{t("historyLocal")}</p><div className="memory-actions">
          <button id="memory-reindex" className="button" type="button" disabled={!status || memoryBusy || !enabled} onClick={() => void runMemoryAction("memory.reindex", t("indexRebuilt"))}>{t("rebuildIndex")}</button>
        </div></div>
      </div>}
      <p id="memory-feedback" className="feedback" role="status">{memoryFeedback}</p>
      {loadError ? <p className="feedback" role="alert">{t("statsUnavailable")}{" "}{loadError}{status ? t("lastSuccessful") : ""}</p> : null}
    </section>
  );
}
