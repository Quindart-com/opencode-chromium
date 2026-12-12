import { useEffect, useState } from "react";
import type { SiteGenerationCandidates, SiteGenerationResult, SiteGenerationState } from "../../../src/shared/rpc.ts";
import { t } from "../../i18n";
import { sendMessage } from "./api";
import { setSiteApis } from "./SiteSettings";
import usePopupQuery from "./usePopupQuery";

type GenerationReply = { result?: SiteGenerationResult };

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
  const [refreshIssue, setRefreshIssue] = useState<"generateApisLoadFail" | "generateApiIndexUnavailable" | null>(null);
  const listing = updated ?? candidates;

  async function refresh(site?: string) {
    setRefreshIssue(null);
    try {
      const { result } = await sendMessage<{ result?: SiteGenerationCandidates }>({ type: "GET_GENERATION_SITES" });
      if (!result || result.scope !== scope || result.needsConsent) throw Error("Unavailable");
      if (result.indexUnavailable) { setRefreshIssue("generateApiIndexUnavailable"); return; }
      setUpdated(!site || result.sites.includes(site) ? result : {
        ...result, sites: [site, ...result.sites.slice(0, 2)], unavailable: [...(result.unavailable ?? []), site],
      });
    } catch { setRefreshIssue("generateApisLoadFail"); }
  }

  async function enable(site: string) {
    await setSiteApis(true, scope);
    setConfirmation(null);
    setUpdated({ ...listing, needsConsent: false });
    void refresh(site);
  }

  return <>{listing.sites.length ? <ul>{listing.sites.map(site => <GenerationRow key={site} site={site} scope={scope}
    pending={listing.pending?.find(item => item.site === site)?.receipt}
    unavailable={listing.unavailable?.includes(site) === true}
    needsConsent={listing.needsConsent === true} confirming={confirmation === site}
    onConfirm={() => setConfirmation(site)} onCancel={() => setConfirmation(null)} enable={() => enable(site)} />)}</ul>
    : <p>{t("noSavedActions")}</p>}
    {refreshIssue && <div className="split-actions"><p role="status">{t(refreshIssue)}</p>
      <button className="button-mini" type="button" onClick={() => void refresh()}>{t("retry")}</button></div>}
  </>;
}

function GenerationRow({ site, scope, pending, unavailable, needsConsent, confirming, onConfirm, onCancel, enable }: {
  pending: string | undefined;
  site: string; scope: string; unavailable: boolean; needsConsent: boolean; confirming: boolean;
  onConfirm(): void; onCancel(): void; enable(): Promise<void>;
}) {
  const [state, setState] = useState<SiteGenerationState | "sending" | "failed" | null>(pending ? "requested" : null);
  const [receipt, setReceipt] = useState(pending);
  const [retryAt, setRetryAt] = useState<number>();
  const [saveFailed, setSaveFailed] = useState(false);
  const retryable = state === "failed" || state === "index_unavailable" || state === "unavailable";
  const disabled = unavailable || state === "sending" || state === "requested" || state === "ready" || state === "throttled";
  useEffect(() => {
    if (state !== "throttled") return;
    const timer = window.setTimeout(() => setState("failed"), Math.max(0, (retryAt ?? 0) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [state, retryAt]);
  useEffect(() => {
    // Older hosts can queue a request but do not return a status receipt.
    if (state !== "requested" || !receipt || unavailable || needsConsent) return;
    let active = true, timer = 0, delay = 5000;
    const deadline = Date.now() + 10 * 60_000;
    async function poll() {
      const response = await sendMessage<GenerationReply>({
        type: "REQUEST_SITE_GENERATION", params: { site, scope, receipt },
      }).catch(() => null);
      if (!active) return;
      const next = response?.result?.state;
      if (next && next !== "requested") {
        setRetryAt(response?.result?.retryAt);
        setState(next);
      }
      else if (Date.now() >= deadline) setState("failed");
      else {
        delay = Math.min(delay * 2, 60_000);
        timer = window.setTimeout(poll, Math.min(delay, deadline - Date.now()));
      }
    }
    timer = window.setTimeout(poll, delay);
    return () => { active = false; window.clearTimeout(timer); };
  }, [state, receipt, site, scope, unavailable, needsConsent]);
  async function request(turnOn = false) {
    setSaveFailed(false);
    setState("sending");
    if (turnOn) {
      try { await enable(); }
      catch { setState(null); setSaveFailed(true); return; }
    }
    try {
      const { result } = await sendMessage<GenerationReply>({
        type: "REQUEST_SITE_GENERATION", params: { site, scope },
      });
      setReceipt(result?.receipt);
      setRetryAt(result?.retryAt);
      setState(result?.state ?? "failed");
    } catch { setState("failed"); }
  }
  const label = state === "throttled" && retryAt ? t("generateApiRetryAt", new Date(retryAt).toLocaleTimeString()) :
    t(state === "sending" ? "generateApiSending" : state === "requested" ? "generateApiRequested" :
    state === "ready" ? "generateApiReady" : unavailable || state === "unavailable" ? "generateApiUnavailable" : "generateApi");
  return <li>
    <div className="generate-api-row"><span>{site}</span>
      {state === "unavailable" && !unavailable && <span role="status">{label}</span>}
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
