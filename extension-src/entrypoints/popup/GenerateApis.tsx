import { useEffect, useState } from "react";
import type { SiteGenerationCandidates, SiteGenerationState } from "../../../src/shared/rpc.ts";
import { t } from "../../i18n";
import { sendMessage } from "./api";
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
  const { data } = usePopupQuery<SiteGenerationCandidates>("GET_GENERATION_SITES", "result", available && painted);
  return <GenerateApisSection key={data?.scope} candidates={available ? data : null} />;
}

export function GenerateApisSection({ candidates }: { candidates: SiteGenerationCandidates | null }) {
  const scope = candidates?.scope;
  if (!scope || !candidates.sites.length) return null;
  return <section className="browser-tools generate-apis" aria-labelledby="generate-apis-title">
    <h2 id="generate-apis-title">{t("generateApisTitle")}</h2>
    <p>{t("generateApisHelp")}</p>
    <ul>{candidates.sites.map(site => <GenerationRow key={site} site={site} scope={scope} />)}</ul>
  </section>;
}

function GenerationRow({ site, scope }: { site: string; scope: string }) {
  const [state, setState] = useState<SiteGenerationState | "sending" | null>(null);
  const disabled = state === "sending" || state === "requested" || state === "ready";
  async function request() {
    setState("sending");
    try {
      const { result } = await sendMessage<{ result?: { state: SiteGenerationState } }>({
        type: "REQUEST_SITE_GENERATION", params: { site, scope },
      });
      setState(result?.state ?? "unavailable");
    } catch { setState("unavailable"); }
  }
  const label = t(state === "sending" ? "generateApiSending" : state === "requested" ? "generateApiRequested" :
    state === "ready" ? "generateApiReady" : "generateApi");
  return <li>
    <div className="generate-api-row"><span>{site}</span>
      <button className="button-mini" type="button" aria-label={disabled ? undefined : t("generateApiFor", site)}
        disabled={disabled} onClick={() => void request()}><span aria-live="polite">{label}</span></button>
    </div>
    {state === "unavailable" && <p role="status">{t("generateApiUnavailable")}</p>}
  </li>;
}
