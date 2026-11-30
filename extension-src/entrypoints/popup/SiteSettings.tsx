import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { clearSharedMessages, sendMessage } from "./api";
import usePopupQuery from "./usePopupQuery";

export type SiteStatus = { enabled: boolean; sharing?: boolean; patternChoice?: boolean; patternSharingSupported?: boolean; configured?: boolean; consentScope?: string };
const SITE_SETTINGS_EVENT = "opencode-site-settings";
/** Tells every mounted switch to reload, since Action Memory can turn on task patterns. */
export function siteSettingsChanged(status?: SiteStatus) {
  clearSharedMessages();
  window.dispatchEvent(new CustomEvent(SITE_SETTINGS_EVENT, { detail: status }));
}

export function useSiteStatus(enabled = true) {
  const query = usePopupQuery<SiteStatus>("GET_SITE_SETTINGS", "result", enabled);
  const [fresh, setFresh] = useState<SiteStatus | null>(null);
  const retry = query.retry;
  useEffect(() => {
    if (!enabled) { setFresh(null); return; }
    const refresh = (event: Event) => {
      const status = (event as CustomEvent<SiteStatus | null>).detail;
      setFresh(status ?? null);
      if (!status) retry();
    };
    window.addEventListener(SITE_SETTINGS_EVENT, refresh);
    return () => window.removeEventListener(SITE_SETTINGS_EVENT, refresh);
  }, [enabled, retry]);
  return enabled ? fresh ?? query.data : null;
}

export default function SiteSettings() {
  const status = useSiteStatus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  // Builds without a registry have nothing behind these switches.
  if (!status?.configured) return null;
  async function change(type: string, enabled: boolean) {
    setBusy(true);
    setError(false);
    try {
      const reply = await sendMessage<{ result?: SiteStatus; error?: string }>({ type, enabled,
        params: { consentScope: status?.consentScope, ...(type === "SET_SITE_SETTINGS" ? { includePackages: true } : {}) } });
      if (!reply.result) throw Error(reply.error);
      siteSettingsChanged(reply.result);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const toggle = (title: string, detail: string, type: string, enabled: boolean, supported: boolean) =>
    <section className="setting-row compact-upload"><div><h2>{title}</h2><small>{detail}</small></div>
      <button type="button" role="switch" aria-label={title} aria-checked={enabled}
        disabled={busy || !supported} className={"switch" + (enabled ? " on" : "")}
        onClick={event => { if (event.nativeEvent.isTrusted) void change(type, !enabled); }}><span /></button>
    </section>;
  return <>
    {toggle(t("contributeTaskPatterns"), t("contributeTaskPatternsDescription"), "SET_PATTERN_SHARING", Boolean(status.sharing), status.patternSharingSupported === true)}
    {toggle(t("sharedSiteReads"), t("sharedSiteReadsDescription"), "SET_SITE_SETTINGS", status.enabled, status.sharing === true)}
    {error && <p role="alert" className="upload-error">{t("siteSettingsSaveFail")}</p>}
  </>;
}
