import { t } from "../../i18n";
import { type NativeStatus, type SemanticState } from "./api";
import ConnectionView from "./ConnectionView";
import HarnessConnections from "./HarnessConnections";
import Icon from "./Icon";
import MemoryView from "./MemoryView";
import ProviderSettings from "./ProviderSettings";
import RuntimeUpdates from "./RuntimeUpdates";
import UploadSettings from "./UploadSettings";
import TelemetrySettings from "./TelemetrySettings";
import SiteSettings from "./SiteSettings";
import type { DecisionSettings } from "./decision-types";
import { routeTitles, type Navigate, type PopupRoute } from "./navigation";
import usePopupQuery from "./usePopupQuery";

export default function SettingsView({ status, route, onNavigate, profileLabel }: { profileLabel?: string | null; status: NativeStatus; route: PopupRoute; onNavigate: Navigate }) {
  const connected = status.state === "connected";
  const decision = usePopupQuery<DecisionSettings>("GET_DECISION_SETTINGS", "result", connected && (route === "assistance" || route === "settings"));
  const semantic = usePopupQuery<SemanticState>("GET_SEMANTIC_SETTINGS", "semantic", connected && route === "assistance");
  const updates = usePopupQuery<{ enabled: boolean }>("GET_RUNTIME_UPDATES", "result", connected && route === "maintenance");
  const upload = usePopupQuery<{ allowWithoutConfirmation: boolean }>("GET_UPLOAD_SETTINGS", "result", route === "settings");
  const fallback = (state: string, available = connected) => t(!available || state === "error" ? "memoryUnavailableShort" : "loadingSettings");
  const row = (key: PopupRoute, detail: string, title = t(routeTitles[key])) => <button id={"open-" + key} type="button" className="setting-row" onClick={() => onNavigate(key)}><span><strong>{title}</strong><small>{detail}</small></span><Icon name="chevron-right" size={14} /></button>;
  const failed = [decision, semantic, updates, upload].filter(query => query.state === "error");
  const retry = failed.length > 0 && <div className="split-actions"><p role="status" className="help-note">{t("settingsStatusUnavailable")}</p><button className="button" type="button" onClick={() => failed.forEach(query => query.retry())}>{t("retry")}</button></div>;
  if (route === "settings") {
    const sharing = decision.data?.ready && decision.data.provider !== "off" && decision.data.shareText && decision.data.shareImages;
    return <div className="settings-list settings-root"><h2>{t("permissionsTitle")}</h2><div className="permissions-group">
      {row("uploads", typeof upload.data?.allowWithoutConfirmation === "boolean" ? t(upload.data.allowWithoutConfirmation ? "uploadsWithoutAsking" : "alwaysAskUploads") : fallback(upload.state, true))}
      {row("capture", decision.data ? t(sharing ? "captureSharingOn" : status.browserCompatible !== false ? "localCaptureOnly" : "captureSharingOff") : fallback(decision.state), t("screenshotSharing"))}
    </div>{row("assistance", t("assistanceSummary"))}{row("maintenance", t("maintenanceSummary"))}{retry}</div>;
  }
  if (route === "assistance") {
    const model = semantic.data?.models?.find(item => item.id === semantic.data?.settings?.modelId);
    return <div className="settings-list">{row("decision", decision.data ? decision.data.provider === "off" ? t("localSearchOnly") : t(decision.data.ready ? "statusConnected" : "assistanceNeedsConnection") : fallback(decision.state))}
      {row("models", semantic.data ? [t(semantic.data.settings?.enabled ? "onLabel" : "offLabel"), model?.label].filter(Boolean).join(" · ") : fallback(semantic.state))}
      <MemoryView view="toggle" available={connected} />{connected && <SiteSettings />}{retry}</div>;
  }
  if (route === "maintenance") return <div className="settings-list">
    <MemoryView view="storage-summary" available={connected} onView={() => onNavigate("storage")} />
    {row("updates", typeof updates.data?.enabled === "boolean" ? t(updates.data.enabled ? "automaticUpdatesOn" : "updatesOff") : fallback(updates.state))}
    {row("connection", t("connectionHelpDetail"))}<TelemetrySettings connected={connected} />{retry}</div>;
  return <div className={"settings-detail settings-" + route}>
    {route === "uploads" && <UploadSettings />}
    {(route === "decision" || route === "advancedDecision") && <ProviderSettings advanced={route === "advancedDecision"} onNavigate={onNavigate} />}
    {["models", "advancedModels", "deepModels", "developer"].includes(route) && <ConnectionView status={status} view="settings" route={route} onNavigate={onNavigate} />}
    {route === "storage" && <MemoryView view="settings" available={connected} />}
    {route === "updates" && <RuntimeUpdates />}
    {route === "connection" && <HarnessConnections status={status} profileLabel={profileLabel} diagnostics />}
  </div>;
}
