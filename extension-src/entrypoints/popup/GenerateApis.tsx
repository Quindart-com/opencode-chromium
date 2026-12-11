import { useEffect, useState } from "react";
import type { SiteGenerationCandidates, SiteGenerationState } from "../../../src/shared/rpc.ts";
import { t } from "../../i18n";
import { sendMessage } from "./api";
import { setSiteApis } from "./SiteSettings";
import usePopupQuery from "./usePopupQuery";

export default function GenerateApis({ available }: { available: boolean }) {
  const [painted, setPainted] = useState(false);
  useEffect(() => {
    if (!available || painted) return;
    let next = 0;
    // Let the connected popup paint before starting background memory work.
    const first = window.requestAnimationFrame(() => { next = window.requestAnimationFrame(() => setPainted(true)); });
    return () => { window.cancelAnimationFrame(first); window.cancelAnimationFrame(next); };
  }, [available, painted]);
  const { data, state, retry } = usePopupQuery<SiteGenerationCandidates>("GET_GENERATION_SITES", "result", available && painted);
  if (!available || !painted || (state === "ready" && !data?.scope)) return null;
  const issue = state === "error" ? "generateApisLoadFail" : data?.indexUnavailable ? "generateApiIndexUnavailable" : null;
  return <section className="generate-apis" aria-labelledby="generate-apis-title">
    <h3 id="generate-apis-title">{t("generateApisTitle")}</h3>
    <p>{t("generateApisHelp")}</p>
    {issue ? <div className="split-actions"><p role="status">{t(issue)}</p>
      <button className="button-mini" type="button" onClick={retry}>{t("retry")}</button></div>
      : data?.scope ? <GenerationList key={data.scope} candidates={data} scope={data.scope} />
      : <p role="status">{t("checking")}</p>}
  </section>;
}

function GenerationList({ candidates, scope }: { candidates: SiteGenerationCandidates; scope: string }) {
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [updated, setUpdated] = useState<SiteGenerationCandidates | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const listing = updated ?? candidates;

  async function refresh(site?: string) {
    setRefreshFailed(false);
    try {
      const { result } = await sendMessage<{ result?: SiteGenerationCandidates }>({ type: "GET_GENERATION_SITES" });
      if (!result || result.scope !== scope || result.needsConsent) throw Error("Unavailable");
      if (result.indexUnavailable) return;
      setUpdated(!site || result.sites.includes(site) ? result : {
        ...result, sites: [site, ...result.sites.slice(0, 2)], unavailable: [...(result.unavailable ?? []), site],
      });
    } catch { setRefreshFailed(true); }
  }

  async function enable(site: string) {
    await setSiteApis(true, scope);
    setConfirmation(null);
    setUpdated({ ...listing, needsConsent: false });
    void refresh(site);
  }

  return <>{listing.sites.length ? <ul>{listing.sites.map(site => <GenerationRow key={site} site={site} scope={scope}
    unavailable={listing.unavailable?.includes(site) === true}
    needsConsent={listing.needsConsent === true} confirming={confirmation === site}
    onConfirm={() => setConfirmation(site)} onCancel={() => setConfirmation(null)} enable={() => enable(site)} />)}</ul>
    : <p>{t("noSavedActions")}</p>}
    {refreshFailed && <div className="split-actions"><p role="status">{t("generateApisLoadFail")}</p>
      <button className="button-mini" type="button" onClick={() => void refresh()}>{t("retry")}</button></div>}
  </>;
}

function GenerationRow({ site, scope, unavailable, needsConsent, confirming, onConfirm, onCancel, enable }: {
  site: string; scope: string; unavailable: boolean; needsConsent: boolean; confirming: boolean;
  onConfirm(): void; onCancel(): void; enable(): Promise<void>;
}) {
  const [state, setState] = useState<SiteGenerationState | "sending" | "failed" | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const retryable = state === "failed" || state === "index_unavailable";
  const disabled = unavailable || (state !== null && !retryable);
  async function request(turnOn = false) {
    setSaveFailed(false);
    setState("sending");
    if (turnOn) {
      try { await enable(); }
      catch { setState(null); setSaveFailed(true); return; }
    }
    try {
      const { result } = await sendMessage<{ result?: { state: SiteGenerationState } }>({
        type: "REQUEST_SITE_GENERATION", params: { site, scope },
      });
      setState(result?.state ?? "failed");
    } catch { setState("failed"); }
  }
  const label = t(state === "sending" ? "generateApiSending" : state === "requested" ? "generateApiRequested" :
    state === "ready" ? "generateApiReady" : unavailable || state === "unavailable" ? "generateApiUnavailable" : "generateApi");
  return <li>
    <div className="generate-api-row"><span>{site}</span>
      {disabled ? <span role="status">{label}</span> : <button className="button-mini" type="button" aria-label={t("generateApiFor", site)}
        disabled={confirming} onClick={event => {
          if (!event.nativeEvent.isTrusted) return;
          if (needsConsent) onConfirm();
          else void request();
        }}>{retryable ? t("retry") : label}</button>}
    </div>
    {state === "index_unavailable" && <p role="status">{t("generateApiIndexUnavailable")}</p>}
    {confirming && <div className="generate-api-confirm">
      <p>{t("generateApiConsent")}</p>
      <button className="button-mini" type="button" disabled={disabled} onClick={event => {
        if (event.nativeEvent.isTrusted) void request(true);
      }}>{t("siteApisTurnOn")}</button>
      <button className="button-mini" type="button" disabled={disabled} onClick={onCancel}>{t("siteApisCancel")}</button>
      {saveFailed && <p role="alert">{t("siteSettingsSaveFail")}</p>}
    </div>}
  </li>;
}
