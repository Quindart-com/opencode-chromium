import { lazy, useEffect, useLayoutEffect, useRef, useState } from "react";
import { browser } from "wxt/browser";
import { t } from "../../i18n";
import { sendMessage, type NativeStatus, type Profile } from "./api";
import ConnectionView from "./ConnectionView";
import HarnessConnections from "./HarnessConnections";
import HomeStatus, { CapabilityDetail } from "./HomeStatus";
import { routeTitles, type PopupRoute } from "./navigation";
import RuntimeSetup from "./RuntimeSetup";
import Icon from "./Icon";
import LazyRouteBoundary from "./LazyRouteBoundary";
import MemoryView from "./MemoryView";
import { FooterInvitation } from "./RepositoryStar";
import SettingsView from "./SettingsView";
import { VersionNotice } from "./RuntimeUpdates";

const DecisionOverview = lazy(() => import("./DecisionOverview"));
const ProfileMenu = lazy(() => import("./ProfileMenu"));

function useNativeStatus(): NativeStatus {
  const [status, setStatus] = useState<NativeStatus>({ state: "unknown" });
  const appliedRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    let port: ReturnType<typeof browser.runtime.connect> | null = null;
    let fallbackTimer: number | null = null;

    const apply = (next: NativeStatus | undefined) => {
      if (!disposed && next) {
        appliedRef.current = true;
        setStatus(next);
      }
    };

    const requestOnce = async () => {
      try {
        const response = await sendMessage<{ status?: NativeStatus }>({ type: "GET_NATIVE_HOST_STATUS" });
        if (response.status) apply(response.status);
      } catch (error) {
        if (!disposed) setStatus({ state: "unavailable", error: error instanceof Error ? error.message : String(error) });
      }
    };

    try {
      port = browser.runtime.connect({ name: "popup-status" });
      port.onMessage.addListener((message: { type?: string; status?: NativeStatus }) => {
        if (message.type === "NATIVE_STATUS" || message.type === "STATUS_SNAPSHOT") apply(message.status);
      });
      fallbackTimer = window.setTimeout(() => {
        if (!appliedRef.current) void requestOnce();
      }, 800);
      port.onDisconnect.addListener(() => {
        if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
        port = null;
        void requestOnce();
      });
    } catch {
      void requestOnce();
    }

    return () => {
      disposed = true;
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      port?.disconnect();
    };
  }, []);

  return status;
}

type Location = { route: PopupRoute; opener: string; scroll: number };

export default function App(): React.JSX.Element {
  const [history, setHistory] = useState<Location[]>(() => window.history.state?.popupRetryHistory ?? [{ route: "home", opener: "", scroll: 0 }]);
  const route = history[history.length - 1]!.route;
  const [profile, setProfile] = useState<Profile | null>(null);
  const profileRevision = useRef(0);
  const status = useNativeStatus();
  const connected = status.state === "connected";
  const heading = useRef<HTMLHeadingElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const restore = useRef<Location | null>(null);
  const previous = useRef(route);
  useEffect(() => {
    if (window.history.state?.popupRetryHistory) window.history.replaceState(null, "");
  }, []);
  useEffect(() => {
    let active = true;
    const revision = ++profileRevision.current;
    void sendMessage<{ profile?: Profile }>({ type: "GET_PROFILE" }).then(response => {
      if (active && revision === profileRevision.current && response.profile) setProfile(response.profile);
    }).catch(() => {});
    return () => { active = false; };
  }, [status.state, route]);
  useLayoutEffect(() => {
    if (previous.current === route) return;
    previous.current = route;
    const back = restore.current;
    restore.current = null;
    scroller.current?.scrollTo(0, back?.scroll ?? 0);
    const target = back?.opener && document.getElementById(back.opener);
    (target || heading.current)?.focus({ preventScroll: true });
  }, [route]);
  function navigate(next: PopupRoute) {
    const active = document.activeElement;
    const opener = active instanceof HTMLElement ? active.id : "";
    const scroll = scroller.current?.scrollTop ?? 0;
    setHistory(current => [...current, { route: next, opener, scroll }]);
  }
  function back() {
    if (history.length < 2) return;
    restore.current = history[history.length - 1]!;
    setHistory(current => current.slice(0, -1));
  }
  function retryRoute() {
    // A fresh document clears the rejected module import and restores this route.
    window.history.replaceState({ popupRetryHistory: history }, "");
    window.location.reload();
  }
  const parentRoute = history.at(-2)?.route;
  const parentLabel = !parentRoute || parentRoute === "home" ? "OpenCode Browser" : t(routeTitles[parentRoute]);
  const profileLabel = [profile?.profileLabel, t("thisBrowserShort")].filter(Boolean).join(" · ");
  const activity = <MemoryView key="memory" view={route === "statistics" ? "statistics" : "overview"} available={connected} onDetails={() => navigate("statistics")} onRetry={() => navigate("connection")} />;
  const decisions = <LazyRouteBoundary key="decisions" onRetry={retryRoute}><DecisionOverview expanded={route === "statistics"} available={connected} /></LazyRouteBoundary>;
  const setupGuide = <a id="footer-setup-guide" href={browser.runtime.getURL("/welcome.html")} target="_blank" rel="noopener">{t("setupGuide")}</a>;
  return <main className={`compact-popup popup-${route}`} onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented && history.length > 1) { event.preventDefault(); back(); }
  }}>
    {route === "home" ? <header id="app-header">
      <img id="app-logo" src="/images/popup/logo.png" width="30" height="30" alt="" />
      <div id="app-identity"><h1 ref={heading} tabIndex={-1}>OpenCode Browser</h1>
        <button className="profile-trigger" id="open-profiles" title={profileLabel} type="button" disabled={!connected} onClick={() => navigate("profiles")}><span>{profileLabel}</span><Icon name="chevron-down" size={12} /></button>
      </div>
      <button id="open-settings" className="icon-button" type="button" aria-label={t("settings")} onClick={() => navigate("settings")}><Icon name="settings" size={16} /></button>
    </header> : <header className="subpage-header">
      <button className="back-button" type="button" aria-label={t("returnToView", parentLabel)} onClick={back}><Icon name="arrow-left" size={16} /></button>
      <div><h1 ref={heading} tabIndex={-1}>{t(routeTitles[route])}</h1><p>{profileLabel}</p></div>
    </header>}
    <div className="popup-scroll" ref={scroller}>
      {route === "home" && <div className="home-stack">
        <VersionNotice status={status} />
        <HarnessConnections status={status} home onNavigate={navigate} />
        <HomeStatus status={status} onNavigate={navigate} />
        <MemoryView view="summary" available={connected} onView={() => navigate("activity")} />
      </div>}
      {route === "profiles" && <LazyRouteBoundary onRetry={retryRoute}><ProfileMenu profile={profile} connected={connected} onRename={() => navigate("profile")} /></LazyRouteBoundary>}
      {(route === "profile" || route === "profileDetails") && <ConnectionView status={status} view="profiles" route={route} onNavigate={navigate} onProfileSaved={value => { profileRevision.current++; setProfile(value); }} />}
      {(route === "activity" || route === "statistics") && (route === "activity" ? [decisions, activity] : [activity, decisions])}
      {route === "connections" && <HarnessConnections status={status} onNavigate={navigate} />}
      {route === "setup" && <><RuntimeSetup /><a className="setup-guide-link" href={browser.runtime.getURL("/welcome.html")} target="_blank" rel="noopener">{t("openSetupGuide")}</a></>}
      {["find", "fill", "capture", "tools"].includes(route) && <CapabilityDetail route={route} status={status} onNavigate={navigate} />}
      {["settings", "uploads", "assistance", "maintenance", "decision", "models", "storage", "updates", "connection", "advancedDecision", "advancedModels", "deepModels", "developer"].includes(route) &&
        <SettingsView route={route} profileLabel={profile?.profileLabel} status={status} onNavigate={navigate} />}
      {route === "updates" && <VersionNotice status={status} inUpdates />}
    </div>
    <div id="popup-feedback" />
    <footer id="app-footer">
      {route === "home" && connected ? <FooterInvitation>{setupGuide}</FooterInvitation>
        : route === "connections" ? setupGuide : <a id="repo-link" href="https://github.com/Quindart-com/opencode-chromium" target="_blank" rel="noopener">{t("sourceGithub")}</a>}
      <span id="app-version">v{browser.runtime.getManifest().version_name ?? browser.runtime.getManifest().version}</span>
    </footer>
  </main>;
}
