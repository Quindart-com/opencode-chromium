import { useEffect, useRef, useState } from "react";
import { browser } from "wxt/browser";
import { t } from "../../i18n";
import { clearSharedMessages, sendMessage } from "./api";
import usePopupQuery from "./usePopupQuery";

type Settings = { enabled: boolean; configured: boolean; environmentDisabled: boolean; browserAllowed?: boolean };
export default function TelemetrySettings({ connected }: { connected: boolean }) {
  const query = usePopupQuery<Settings>("GET_TELEMETRY_SETTINGS", "result", connected);
  const [saved, setSaved] = useState<Settings | null>(null);
  const response = connected ? saved ?? query.data : null;
  const settings = typeof response?.enabled === "boolean" && typeof response?.configured === "boolean" ? response : null;
  const unavailable = !settings && query.state !== "loading";
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const saving = useRef(false);
  const retry = query.retry;
  useEffect(() => {
    const refresh = () => { setSaved(null); retry(); };
    const permissions = browser.permissions;
    permissions?.onAdded?.addListener(refresh);
    permissions?.onRemoved?.addListener(refresh);
    return () => { permissions?.onAdded?.removeListener(refresh); permissions?.onRemoved?.removeListener(refresh); };
  }, [retry]);
  async function change(enabled: boolean) {
    if (saving.current || !settings) return;
    saving.current = true; setBusy(true); setError("");
    try {
      if (enabled && settings.browserAllowed === false) {
        const granted = await browser.permissions.request({ data_collection: ["technicalAndInteraction"] } as unknown as Parameters<typeof browser.permissions.request>[0]);
        if (!granted) { setError(t("diagnosticsBrowserPermission")); return; }
      }
      const reply = await sendMessage<{ result?: Settings; error?: string }>({ type: "SET_TELEMETRY_SETTINGS", enabled });
      if (reply.error || !reply.result) throw Error();
      clearSharedMessages(); setSaved(reply.result);
    } catch { setError(t("diagnosticsSaveFail")); }
    finally { saving.current = false; setBusy(false); }
  }
  const enabled = settings?.enabled === true && settings.browserAllowed !== false && !settings.environmentDisabled;
  return <section className="setting-row compact-upload" aria-labelledby="diagnostics-title">
    <div><h2 id="diagnostics-title">{t("anonymousDiagnostics")}</h2><small id="diagnostics-copy">{t(!settings ? !connected || unavailable ? "diagnosticsLoadFail" : "loadingSettings" : settings.environmentDisabled ? "diagnosticsEnvironment" : settings.configured ? "diagnosticsDescription" : "diagnosticsLocalOnly")}</small></div>
    {settings && <button type="button" role="switch" aria-label={t("anonymousDiagnostics")} aria-describedby="diagnostics-copy" aria-checked={enabled}
      className={`switch${enabled ? " on" : ""}`} disabled={busy || settings.environmentDisabled}
      onClick={event => { if (event.nativeEvent.isTrusted) void change(!enabled); }}><span /></button>}
    {!settings && connected && unavailable && <button className="text-button" onClick={query.retry}>{t("retry")}</button>}
    {error && <p role="alert" className="upload-error">{error}</p>}
  </section>;
}
