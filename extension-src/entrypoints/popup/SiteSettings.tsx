import { useState } from "react";
import { t } from "../../i18n";
import { clearSharedMessages, sendMessage } from "./api";
import usePopupQuery from "./usePopupQuery";

export type SiteStatus = { enabled: boolean; sharing?: boolean; configured?: boolean; consentScope?: string; mergedApisSupported?: boolean };

export async function setSiteApis(enabled: boolean, consentScope?: string) {
  const { result, error } = await sendMessage<{ result?: SiteStatus; error?: string }>({
    type: "SET_SITE_APIS", enabled, params: { consentScope },
  });
  if (!result || result.enabled !== enabled) throw Error(error);
  clearSharedMessages();
  return result;
}

async function disableLegacySiteApis() {
  let failed = false;
  for (const type of ["SET_PATTERN_SHARING", "SET_SITE_SETTINGS"]) {
    const reply = await sendMessage<{ result?: SiteStatus; error?: string }>({ type, enabled: false }).catch(() => null);
    if (!reply?.result || reply.error) failed = true;
  }
  clearSharedMessages();
  const { result, error } = await sendMessage<{ result?: SiteStatus; error?: string }>({ type: "GET_SITE_SETTINGS" });
  if (failed || error || result?.enabled !== false || result.sharing !== false) throw Error(error);
  return result;
}

export default function SiteSettings() {
  const { data } = usePopupQuery<SiteStatus>("GET_SITE_SETTINGS", "result", true);
  const [saved, setSaved] = useState<SiteStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const status = saved ?? data;
  if (!status || !status.configured) return null;

  async function change(enabled: boolean) {
    setBusy(true);
    setError(false);
    try { setSaved(await (status?.mergedApisSupported === true ? setSiteApis(enabled, status.consentScope) : disableLegacySiteApis())); }
    catch { setError(true); }
    finally { setBusy(false); }
  }

  return <>
    <section className="setting-row compact-upload"><div><h2>{t("siteApis")}</h2>
      <small>{t(status.mergedApisSupported ? "siteApisDescription" : "siteApisUpdateRequired")}</small></div>
      {status.mergedApisSupported === true ? <button type="button" role="switch" aria-label={t("siteApis")} aria-checked={status.enabled}
        disabled={busy} className={"switch" + (status.enabled ? " on" : "")}
        onClick={event => { if (event.nativeEvent.isTrusted) void change(!status.enabled); }}><span /></button> :
        (status.enabled || status.sharing) && <button type="button" className="button-mini" disabled={busy}
          onClick={event => { if (event.nativeEvent.isTrusted) void change(false); }}>{t("siteApisTurnOff")}</button>}
    </section>
    {error && <p role="alert" className="upload-error">{t("siteSettingsSaveFail")}</p>}
  </>;
}
