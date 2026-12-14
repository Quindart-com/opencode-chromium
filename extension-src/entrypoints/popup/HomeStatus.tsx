import { useState } from "react";
import { t } from "../../i18n";
import { sendMessage, type NativeStatus, type SemanticState, type DecisionSettings } from "./api";
import type { SiteStatus } from "./SiteSettings";
import GenerateApis from "./GenerateApis";
import Icon from "./Icon";
import { type Navigate, type PopupRoute } from "./navigation";
import usePopupQuery from "./usePopupQuery";

const capabilities = [
  { route: "find", icon: "find-pages", label: "findPages", help: "findPagesCapabilityHelp" },
  { route: "fill", icon: "fill-forms", label: "fillForms", help: "fillFormsCapabilityHelp" },
  { route: "capture", icon: "capture", label: "captureScreens", help: "captureCapabilityHelp" },
] as const;
const sharesImages = (decision: DecisionSettings) => decision.ready && decision.provider !== "off" && decision.shareText && decision.shareImages;

export default function HomeStatus({ status, onNavigate }: { status: NativeStatus; onNavigate: Navigate }) {
  const connected = status.state === "connected";
  const decision = usePopupQuery<DecisionSettings>("GET_DECISION_SETTINGS", "result", connected);
  const semantic = usePopupQuery<SemanticState>("GET_SEMANTIC_SETTINGS", "semantic", connected);
  const failed = decision.state === "error" || semantic.state === "error";
  const usable = connected && status.browserCompatible !== false;
  const sites = usePopupQuery<SiteStatus>("GET_SITE_SETTINGS", "result", usable);
  const checking = ["unknown", "connecting", "reconnecting"].includes(status.state ?? "unknown");
  return <>
    <section className="browser-tools" aria-labelledby="browser-tools-title">
      <h2 id="browser-tools-title">{t("availableToAgent")}</h2>
      <ul>{capabilities.map(capability => <li key={capability.route}>
        <button id={"open-" + capability.route} className="capability-button" type="button" onClick={() => onNavigate(usable ? capability.route : "tools")}>
          <Icon name={capability.icon} size={14} /><span>{t(capability.label)}</span>
          <small className={usable ? "online-text" : ""}>{t(usable ? "capabilityAvailable" : checking ? "checking" : "memoryUnavailableShort")}</small><Icon name="chevron-right" size={12} />
        </button>
      </li>)}</ul>
      {usable && sites.data?.configured && sites.data.enabled === true && sites.data.mergedApisSupported === true && <GenerateApis />}
    </section>
    {connected && <div className="home-decision"><button type="button" id="open-decision" className="setting-row home-link" onClick={() => onNavigate("decision")}>
      <span><strong>{t("decisionAssistance")}</strong><small>{failed ? t("assistanceStatusUnavailable") : !semantic.data || !decision.data ? t("checking") :
        [t(semantic.data.settings?.enabled ? "localSearchOn" : "localSearchOff"), t(sharesImages(decision.data) ? "captureSharingOn" : "captureSharingOff")].join(" · ")}</small></span><Icon name="chevron-right" size={14} /></button>
      {failed && <button className="text-button" type="button" onClick={() => { decision.retry(); semantic.retry(); }}>{t("retry")}</button>}
    </div>}
  </>;
}

export function CapabilityDetail({ route, status, onNavigate }: { route: PopupRoute; status: NativeStatus; onNavigate: Navigate }) {
  const usable = status.state === "connected" && status.browserCompatible !== false;
  const decision = usePopupQuery<DecisionSettings>("GET_DECISION_SETTINGS", "result", route === "capture" && usable);
  const [working, setWorking] = useState(false), [feedback, setFeedback] = useState("");
  const capability = capabilities.find(item => item.route === route);
  async function reconnect() {
    setWorking(true); setFeedback("");
    try {
      const response = await sendMessage<{ error?: string }>({ type: "RECONNECT_NATIVE_HOST" });
      if (response.error) throw Error();
      setFeedback(t("bridgeReconnecting"));
    } catch { setFeedback(t("bridgeReconnectHelp")); }
    finally { setWorking(false); }
  }
  if (!usable) return <section className="permission-card"><h2>{t(status.browserCompatible === false ? "updateTools" : "bridgeNotConnected")}</h2><p>{t(status.browserCompatible === false ? "connectionUpgrade" : "bridgeConnectHelp")}</p>
    <div className="split-actions"><button className="button" type="button" disabled={working} onClick={() => void reconnect()}>{t("retry")}</button><button id="open-setup" className="button" type="button" onClick={() => onNavigate("setup")}>{t("setupGuide")}</button></div>
    {feedback && <p role="status">{feedback}</p>}</section>;
  if (!capability) return <div className="settings-list">{capabilities.map(item => <button key={item.route} id={"open-" + item.route} className="setting-row" type="button" onClick={() => onNavigate(item.route)}><span>{t(item.label)}</span><Icon name="chevron-right" size={14} /></button>)}</div>;
  return <>
    <section className="permission-card"><div className="section-heading">{route === "capture" && <h2>{t("localCapture")}</h2>}<strong className="online-text">{t("capabilityAvailable")}</strong></div><p>{t(capability.help)}</p></section>
    {route === "capture" && <section className="permission-card"><div className="section-heading"><h2>{t("screenshotSharing")}</h2><span>{t(decision.data ? sharesImages(decision.data) ? "onLabel" : "offLabel" : decision.state === "error" ? "memoryUnavailableShort" : "checking")}</span></div>
      {decision.state === "error" ? <button className="text-button" onClick={decision.retry}>{t("retry")}</button> : decision.data && <p>{t(sharesImages(decision.data) ? "screenshotsEnabledHelp" : "screenshotsDisabledHelp")}</p>}
      <button id="open-sharing" className="button" type="button" onClick={() => onNavigate("decision")}>{t("decisionAssistance")}</button></section>}
  </>;
}
