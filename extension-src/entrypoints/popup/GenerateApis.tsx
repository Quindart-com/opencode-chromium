import { useEffect, useState } from "react";
import type { SiteGenerationCandidates, SiteGenerationState } from "../../../src/shared/rpc.ts";
import { t } from "../../i18n";
import { sendMessage } from "./api";
import { setSiteApis } from "./SiteSettings";
import usePopupQuery from "./usePopupQuery";

type GenerationReply = { result?: { state: SiteGenerationState; receipt?: string } };

export default function GenerateApis({ available }: { available: boolean }) {
  const [painted, setPainted] = useState(false);
  useEffect(() => {
    if (!available || painted) return;
    let next = 0;
    // Let the connected popup paint before starting background memory work.
    const first = window.requestAnimationFrame(() => { next = window.requestAnimationFrame(() => setPainted(true)); });
    return () => { window.cancelAnimationFrame(first); window.cancelAnimationFrame(next); };
  }, [available, painted]);
  const { data } = usePopupQuery<SiteGenerationCandidates>("GET_GENERATION_SITES", "result", available && painted);
  return <GenerateApisSection key={data?.scope} candidates={available ? data : null} />;
}

function GenerateApisSection({ candidates }: { candidates: SiteGenerationCandidates | null }) {
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [updated, setUpdated] = useState<SiteGenerationCandidates | null>(null);
  const scope = candidates?.scope;
  if (!scope) return null;
  const listing = updated ?? candidates;

  async function enable(site: string) {
    await setSiteApis(true, scope);
    setConfirmation(null);
    setUpdated({ ...listing, needsConsent: false });
    void sendMessage<{ result?: SiteGenerationCandidates }>({ type: "GET_GENERATION_SITES" }).then(({ result }) => {
      if (!result || result.scope !== scope || result.needsConsent) return;
      setUpdated(result.sites.includes(site) ? result : {
        ...result, sites: [site, ...result.sites.slice(0, 2)], unavailable: [...(result.unavailable ?? []), site],
      });
    }).catch(() => {});
  }

  return <section className="generate-apis" aria-labelledby="generate-apis-title">
    <h3 id="generate-apis-title">{t("generateApisTitle")}</h3>
    <p>{t("generateApisHelp")}</p>
    {listing.sites.length ? <ul>{listing.sites.map(site => <GenerationRow key={site} site={site} scope={scope}
      unavailable={listing.unavailable?.includes(site) === true}
      needsConsent={listing.needsConsent === true} confirming={confirmation === site}
      onConfirm={() => setConfirmation(site)} onCancel={() => setConfirmation(null)} enable={() => enable(site)} />)}</ul>
      : <p>{t("noSavedActions")}</p>}
  </section>;
}

function GenerationRow({ site, scope, unavailable, needsConsent, confirming, onConfirm, onCancel, enable }: {
  site: string; scope: string; unavailable: boolean; needsConsent: boolean; confirming: boolean;
  onConfirm(): void; onCancel(): void; enable(): Promise<void>;
}) {
  const [state, setState] = useState<SiteGenerationState | "sending" | "failed" | null>(null);
  const [receipt, setReceipt] = useState<string>();
  const [saveFailed, setSaveFailed] = useState(false);
  const disabled = unavailable || state === "sending" || state === "requested" || state === "ready";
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
      if (next && next !== "requested") setState(next);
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
      setState(result?.state ?? "failed");
    } catch { setState("failed"); }
  }
  const label = t(state === "sending" ? "generateApiSending" : state === "requested" ? "generateApiRequested" :
    state === "ready" ? "generateApiReady" : unavailable || state === "unavailable" ? "generateApiUnavailable" : "generateApi");
  return <li>
    <div className="generate-api-row"><span>{site}</span>
      {state === "unavailable" && !unavailable && <span role="status">{label}</span>}
      {disabled ? <span role="status">{label}</span> : <button className="button-mini" type="button" aria-label={t("generateApiFor", site)}
        disabled={confirming} onClick={event => {
          if (!event.nativeEvent.isTrusted) return;
          if (needsConsent) onConfirm();
          else void request();
        }}>{state === "failed" || state === "unavailable" ? t("retry") : label}</button>}
    </div>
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
