import { useEffect,useState } from "react";
import Icon from "./Icon";
import { createPortal } from "react-dom";
import { decisionChoice,decisionChoices,decisionFamilies,decisionServiceLabel,decisionServices } from "../../../src/shared/decision-catalog.ts";
import { t } from "../../i18n";
import { clearSharedMessages,sendMessage,type DecisionSettings } from "./api";

const providerMessages = new Map<string, string>([
  ["Connected. API key and decision model verified.", "providerSuccess"],
  ["API key rejected. Check the key and selected service.", "providerInvalidKey"],
  ["This key does not have access to the decision model.", "providerDenied"],
  ["Add credits or increase your API key's spending limit.", "providerCredit"],
  ["Service rate limit reached. Try the test again later.", "providerRate"],
  ["Connection timed out. Check your network and try again.", "providerTimeout"],
  ["Check your provider settings and API key.", "providerCheck"],
  ["Invalid provider and service.", "providerCheck"],
  ["Enter an API key or configure the environment variable in Advanced settings.", "providerNeedKey"],
  ["OpenRouter is unavailable. Try again later.", "providerUnavailable"],
  ["Could not reach OpenRouter. Check your network and try again.", "providerNetwork"],
  ["The decision test failed. Settings were not changed; try again later.", "providerDecisionFail"],
  ["Local OneJev verified. Inference stays on this computer.", "providerLocalSuccess"],
  ["Local OneJev model or Python runtime was not found. Install the local runtime or set ONEJEV_MODEL_DIR and ONEJEV_PYTHON.", "providerLocalMissing"],
  ["Local OneJev timed out while loading or deciding. Check the local runtime and try again.", "providerLocalTimeout"],
  ["The local OneJev test did not return the expected answer. Check the local runtime and try again.", "providerLocalFailed"],
]);
const translateProviderMessage = (message: string) => {
  const key = providerMessages.get(message);
  return key ? t(key) : message;
};

const defaults: DecisionSettings = { provider: "off", route: "openrouter", shareText: false, shareImages: false, keyEnv: "OPENROUTER_API_KEY" };
const selection = (settings: DecisionSettings) => decisionChoice(settings)?.id ?? "off";
type TestResult = { ok: boolean; settings?: DecisionSettings; message?: string; elapsedMs?: number; authMs?: number;
  usage?: { input_tokens: number; output_tokens: number; cost?: number } };

export default function ProviderSettings({ advanced, onNavigate }: { advanced: boolean; onNavigate: import("./navigation").Navigate }) {
  const [footer, setFooter] = useState<HTMLElement | null>(null);
  const [settings, setSettings] = useState(defaults);
  const [apiKey, setApiKey] = useState("");
  const [saved, setSaved] = useState<DecisionSettings | null>(null);
  const unsaved = saved && (apiKey !== "" || (["provider", "route", "keyEnv", "shareImages", "textModel", "imageModelOverride"] as const).some(key => settings[key] !== saved[key]));
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [loaded, setLoaded] = useState(false), [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const enabled = settings.provider !== "off";
  const jev = settings.provider === "jev";
  const local = settings.provider === "onejev-local";
  useEffect(() => { setFooter(document.getElementById("popup-feedback")); }, []);
  useEffect(() => {
    let disposed = false;
    void sendMessage<{ result?: DecisionSettings; error?: string }>({ type: "GET_DECISION_SETTINGS" }).then(response => {
      if (disposed) return;
      if (!response.result) throw new Error("unavailable");
      setSettings(response.result); setSaved(response.result); setLoaded(true); setError(false); setMessage("");
    }).catch(() => {
      if (!disposed) { setError(true); setMessage(t("connectReopen")); }
    });
    void import("wxt/browser").then(async ({ browser }) => {
      const state = await browser.storage.local.get("localModelDeprecationDismissed");
      if (!disposed) setDismissed(state.localModelDeprecationDismissed === true);
    }).catch(() => {});
    return () => { disposed = true; };
  }, [attempt]);
  function choose(value: string) {
    const choice = decisionChoices.find(item => item.id === value), route = choice?.route ?? settings.route;
    const keyEnv = route === "local" ? settings.keyEnv : decisionServices[route].keyEnv;
    setSettings({ ...settings, provider: choice?.provider ?? "off", route, keyEnv, shareImages: false,
      textModel: undefined, imageModelOverride: undefined, ready: false,
      credentialConfigured: route === "local" ? false : settings.credentialRoutes?.includes(route) ?? (route === settings.route && settings.credentialConfigured) });
    setApiKey(""); setMessage(""); setTest(null); setError(false);
  }
  function editSettings(patch: Partial<DecisionSettings>) {
    setSettings(current => ({ ...current, ...patch, ready: false }));
    setMessage(""); setTest(null); setError(false);
  }
  async function save() {
    setBusy(true); setError(false); setMessage(""); setTest(null);
    try {
      const next = { ...settings, shareText: enabled, shareImages: enabled && settings.shareImages };
      if (enabled) {
        const response = await sendMessage<{ result?: TestResult }>({ type: "TEST_DECISION_CONNECTION", settings: next, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
        if (!response.result) throw new Error(t("cannotConnect"));
        setTest(response.result); setError(!response.result.ok);
        setMessage(response.result.message ? translateProviderMessage(response.result.message) : t("testFailed"));
        if (response.result.ok && response.result.settings) { clearSharedMessages(); setSettings(response.result.settings); setSaved(response.result.settings); setApiKey(""); }
      } else {
        const response = await sendMessage<{ result?: DecisionSettings }>({ type: "SET_DECISION_SETTINGS", settings: next });
        if (!response.result) throw new Error(t("cannotSaveReconnect"));
        clearSharedMessages();
        setSettings(response.result); setSaved(response.result); setApiKey(""); setMessage(t("decisionOff"));
      }
    } catch (cause) { setError(true); setMessage(cause instanceof Error ? cause.message : t("cannotSaveSettings")); }
    finally { setBusy(false); }
  }
  async function removeKey() {
    setBusy(true);
    try {
      const response = await sendMessage<{ result?: DecisionSettings }>({ type: "REMOVE_DECISION_KEY" });
      if (!response.result) throw new Error(t("cannotRemoveKey"));
      clearSharedMessages();
      setSettings(response.result); setSaved(response.result); setApiKey(""); setTest(null); setError(false);
      setMessage(t("keyRemoved"));
    } catch { setError(true); setMessage(t("removeKeyFailure")); }
    finally { setBusy(false); }
  }
  async function dismiss() {
    const { browser } = await import("wxt/browser");
    await browser.storage.local.set({ localModelDeprecationDismissed: true }); setDismissed(true);
  }
  return <section className="provider-settings" aria-labelledby="decision-heading">
    <h2 id="decision-heading">{t("decisionAssistance")}</h2>
    {!advanced && <p className="provider-intro">{t("decisionHelp")}</p>}
    <form id="provider-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      {!advanced && <div className="provider-field">
        <label htmlFor="decision-provider">{t("service")}</label>
        <select id="decision-provider" value={loaded ? selection(settings) : ""} disabled={!loaded || busy} onChange={event => choose(event.target.value)}>
          {!loaded && <option value="">{t(error ? "memoryUnavailableShort" : "loadingSettings")}</option>}<option value="off">{t("serviceOff")}</option>
          {decisionChoices.map(choice => <option key={choice.id} value={choice.id}>{choice.provider === "openai-decisions" ? "OpenAI " : ""}{decisionFamilies[choice.provider]} · {decisionServiceLabel(choice.route) ?? choice.route}</option>)}
        </select>
      </div>}
      {!loaded && error && <button className="button" type="button" onClick={() => setAttempt(value => value + 1)}>{t("retry")}</button>}
      {enabled && <>{!advanced && <>
        {!local && <div className="provider-field">
          <label htmlFor="decision-api-key">{t("apiKey")}</label>
          <input id="decision-api-key" type="password" value={apiKey} spellCheck={false} autoComplete="new-password" maxLength={1024}
            placeholder={settings.credentialConfigured ? t("replaceKey") : t("pasteKey")}
            disabled={busy} onChange={event => { setApiKey(event.target.value); editSettings({}); }} aria-describedby="decision-key-help" />
          <p id="decision-key-help">{t("keyPrivacy")}</p>
        </div>}
        <p className="provider-consent">{local ? t("providerLocalConsent") : t("providerConsent", settings.route === "openrouter" ? "OpenRouter" : settings.route === "openai" ? "OpenAI Platform" : "TypeSafe")}</p>
        <label className="checkbox-row screenshot-preference"><input type="checkbox" checked={settings.shareImages} disabled={busy} onChange={event => { if (event.nativeEvent.isTrusted) editSettings({ shareImages: event.target.checked }); }} /><span>{t("allowScreenshots")}<small className="help-note">{settings.shareImages ? local ? t("imageLocalNotice") : t(jev ? "imageJevNotice" : "imageNotice", settings.route === "openrouter" ? "OpenRouter" : settings.route === "openai" ? "OpenAI Platform" : "TypeSafe") : t("pageTextOnly")}</small></span></label>
        <button id="open-advancedDecision" className="setting-row route-row" type="button" onClick={() => onNavigate("advancedDecision")}>{t("decisionAdvanced")}<Icon name="chevron-right" size={14} /></button></>}
        {advanced && <div className="provider-advanced">
          {local ? <>
            <p className="help-note">{t(settings.local?.available === false ? "localRuntimeMissing" : "localRuntimeFound")}</p>
            {settings.local?.detail && <p>{settings.local.detail}</p>}
          </> : <>
            <div className="provider-field">
              <label htmlFor="decision-key-env">{t("variableName")}</label>
              <input id="decision-key-env" value={settings.keyEnv} pattern="[A-Z_][A-Z0-9_]*" required spellCheck={false} autoComplete="off" disabled={busy}
                onChange={event => editSettings({ keyEnv: event.target.value })} />
              <p>{t("environmentAlternative")}</p>
            </div>
            <div className="provider-field"><label htmlFor="decision-text-model">{t("decisionTextModel")}</label><input id="decision-text-model" value={settings.textModel ?? ""} placeholder={decisionChoice(settings)?.model} disabled={busy} pattern="[A-Za-z0-9_/.+\-]{1,100}" maxLength={100} onChange={event => editSettings({ textModel: event.target.value || undefined })} /><p>{t("decisionModelHelp")}</p></div>
            {settings.shareImages && <div className="provider-field"><label htmlFor="decision-image-model">{t("decisionImageModel")}</label><input id="decision-image-model" value={settings.imageModelOverride ?? ""} placeholder={decisionChoice(settings)?.imageModel} disabled={busy} pattern="[A-Za-z0-9_/.+\-]{1,100}" maxLength={100} onChange={event => editSettings({ imageModelOverride: event.target.value || undefined })} /></div>}
            {settings.credentialConfigured && <button type="button" className="provider-dismiss" disabled={busy} onClick={() => void removeKey()}>{t("removeKey")}</button>}
          </>}
        </div>}
      </>}
    </form>
    {footer && createPortal(<div className="provider-save-row">
      <p className={`provider-feedback${error ? " provider-feedback-error" : test?.ok ? " provider-feedback-ok" : ""}`} role="status" aria-live="polite">
        {message || (!loaded ? t("loadingSettings") : unsaved ? t("unsavedPreference") : settings.ready ? t("decisionEnabled") : enabled ? t("saveTestEnable") : t("localSearchActive"))}
        {test?.elapsedMs !== undefined && <span className="provider-timing">{test.authMs !== undefined ? `${t("keyCheck", String(Math.round(test.authMs)))} ` : ""}{t("decision")} {Math.round(test.elapsedMs)} ms
          {test.usage ? ` · ${t("inputTokens", String(test.usage.input_tokens))}${test.usage.cost !== undefined ? ` · $${test.usage.cost.toFixed(6)}` : ""}` : ""}</span>}
      </p>
      <button className="provider-save" type="submit" form="provider-form" disabled={!loaded || busy}>{t(busy ? "testing" : enabled ? "saveTest" : "saveSettings")}</button>
    </div>, footer)}
    {!advanced && !dismissed && <details className="provider-migration">
      <summary>{t("modelMigration")}</summary>
      <p>{t("migrationText")}</p>
      <button className="provider-dismiss" type="button" onClick={() => void dismiss().catch(() => { setError(true); setMessage(t("dismissFailure")); })}>{t("dismissNotice")}</button>
    </details>}
  </section>;
}
