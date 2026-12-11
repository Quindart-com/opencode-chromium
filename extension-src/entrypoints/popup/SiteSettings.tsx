import { useState } from "react";
import { t } from "../../i18n";
import { clearSharedMessages, sendMessage } from "./api";
import usePopupQuery from "./usePopupQuery";

type SiteStatus = { enabled: boolean; configured?: boolean; consentScope?: string; mergedApisSupported?: boolean };

export async function setSiteApis(enabled: boolean, consentScope?: string) {
  const { result, error } = await sendMessage<{ result?: SiteStatus; error?: string }>({
    type: "SET_SITE_APIS", enabled, params: { consentScope },
  });
  if (!result || result.enabled !== enabled) throw Error(error);
  clearSharedMessages();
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
    try { setSaved(await setSiteApis(enabled, status?.consentScope)); }
    catch { setError(true); }
    finally { setBusy(false); }
  }

  return <>
    <section className="setting-row compact-upload"><div><h2>{t("siteApis")}</h2>
      <small>{t(status.mergedApisSupported ? "siteApisDescription" : "siteApisUpdateRequired")}</small></div>
      {status.mergedApisSupported === true && <button type="button" role="switch" aria-label={t("siteApis")} aria-checked={status.enabled}
        disabled={busy} className={"switch" + (status.enabled ? " on" : "")}
        onClick={event => { if (event.nativeEvent.isTrusted) void change(!status.enabled); }}><span /></button>}
    </section>
    {error && <p role="alert" className="upload-error">{t("siteSettingsSaveFail")}</p>}
  </>;
}
