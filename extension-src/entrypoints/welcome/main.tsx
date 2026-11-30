import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { browser } from "wxt/browser";
import { setDocumentLanguage, t } from "../../i18n";
import "./welcome.css";

const setupCommand = "npx -y opencode-chromium@latest setup --all";
const repository = "https://github.com/Quindart-com/opencode-chromium";
const updated = new URLSearchParams(location.search).get("view") === "updated";
const version = browser.runtime.getManifest().version;
const releaseRows = [
  ["beforeAfter", "compareSnapshots"], ["tabPurpose", "tabGroups"],
  ["moreContext", "contextDetails"], ["clearerSetup", "setupDetails"], ["saferSessions", "saferDetails"],
] as const;

function SetupCommand() {
  const [feedback, setFeedback] = useState("");
  const command = useRef<HTMLElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(setupCommand);
      setFeedback("welcomeCopied");
    } catch {
      setFeedback("welcomeCopyFailure");
      if (command.current) {
        command.current.focus();
        const range = document.createRange();
        range.selectNodeContents(command.current);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
    }
  }
  return <>
    <div className="command"><code ref={command} tabIndex={-1}>{setupCommand}</code><button className="control" onClick={copy}>{t("copyCommand")}</button></div>
    <div className={`copy-feedback feedback${feedback === "welcomeCopyFailure" ? " error" : ""}`} role="status">{feedback && t(feedback)}</div>
  </>;
}

function GuideFooter() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  async function readPreference() {
    setBusy(true);
    setMessage("");
    try {
      const stored = await browser.storage.local.get("showReleaseNotes");
      setEnabled(stored.showReleaseNotes !== false);
    } catch {
      setMessage("welcomeReadFailure");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { void readPreference(); }, []);
  async function toggle(value: boolean) {
    const previous = enabled;
    setEnabled(value);
    setBusy(true);
    try {
      await browser.storage.local.set({ showReleaseNotes: value });
      setMessage("welcomeSaved");
    } catch {
      setEnabled(previous);
      setMessage("welcomeSaveFailure");
    } finally {
      setBusy(false);
    }
  }
  return <>
    <div className={`feedback${message.endsWith("Failure") ? " error" : ""}`} role="status">{message && t(message)}{" "}
      {message === "welcomeReadFailure" && <button className="text-action" disabled={busy} onClick={readPreference}>{t("retry")}</button>}
    </div>
    <footer className="guide-footer">
      <label><input type="checkbox" ref={input => { if (input) input.indeterminate = enabled === null; }}
        disabled={busy || enabled === null} checked={enabled === true} onChange={event => void toggle(event.target.checked)} />{t("showNotes")}</label>
      <nav aria-label={t("help")}>
        <a href={`${repository}/blob/master/docs/runtime-updates.md#connection-recovery`} target="_blank" rel="noreferrer">{t("help")}</a>
        <a href={`${repository}/blob/master/docs/PRIVACY.md`} target="_blank" rel="noreferrer">{t("privacy")}</a>
        <button className="text-action" onClick={() => window.close()}>{t("closeGuide")}</button>
      </nav>
    </footer>
  </>;
}

function Welcome() {
  const [firefoxDetail, setFirefoxDetail] = useState(false);
  const [panelFeedback, setPanelFeedback] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const firefoxLink = useRef<HTMLButtonElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (moved.current) (firefoxDetail ? heading : firefoxLink).current?.focus();
  }, [firefoxDetail]);
  function showFirefox(show: boolean) {
    moved.current = true;
    setPanelFeedback("");
    setFirefoxDetail(show);
  }
  async function openPanel() {
    try {
      await browser.action.openPopup();
      setPanelFeedback("");
    } catch {
      setPanelFeedback(t("welcomeOpenFailure"));
    }
  }
  return <main className={`sheet guide${firefoxDetail ? " firefox-guide" : ""}`}>
    <header className="brand">
      <img src="/images/icon128.png" alt="" /><a href={repository} target="_blank" rel="noreferrer">OpenCode Browser</a>
      {!firefoxDetail && <small>{updated ? `v${version}` :
        <a href="?view=updated" aria-label={`${t("readNotes")} · ${t("welcomeVersion", version)}`}>v{version}</a>}</small>}
    </header>
    <div className="intro">
      <h1 ref={heading} tabIndex={-1}>{t(updated ? "welcomeUpdated" : "welcomeIntro")}</h1>
      <p>{updated ? t("welcomeVersion", version) : t(firefoxDetail ? "welcomeFirefoxIntro" : "welcomeDescription")}</p>
    </div>
    {updated ? <dl className="changes">
      {releaseRows.map(([title, detail]) => <div key={title}><dt>{t(title)}</dt><dd>{t(detail)}</dd></div>)}
    </dl> : firefoxDetail ? <>
      <SetupCommand />
      <section className="firefox-info">
        <h2>{t("firefoxExtra")}</h2><p>{t("welcomeFirefox")}</p>
        <a className="control" href={`${repository}/blob/master/docs/firefox.md`} target="_blank" rel="noreferrer">{t("firefoxInstructions")}</a>
      </section>
    </> : <ol className="steps">
      <li><h2>{t("runTerminal")}</h2><SetupCommand />
        <button ref={firefoxLink} className="firefox-link" onClick={() => showFirefox(true)}>{t("firefoxExtra")}</button>
      </li>
      <li><h2>{t("welcomeReopenTitle")}</h2><p>{t("reopenAgent")}</p></li>
      <li><h2>{t("welcomeCheckTitle")}</h2><p>{t("welcomeCheckDetail")}</p></li>
    </ol>}
    <div className="guide-actions">
      {updated && <a className="control" href={`https://quindart-com.github.io/opencode-chromium/updates/#v${encodeURIComponent(version)}`} target="_blank" rel="noreferrer">{t("readNotes")}</a>}
      <button className="control primary" onClick={openPanel}>{t("openPanel")}</button>
    </div>
    <div className="guide-feedback feedback" role="status">{panelFeedback}</div>
    {firefoxDetail ? <button className="back-link" onClick={() => showFirefox(false)}>
      <span>{t("welcomeBack")}<small>{t("welcomeBackDetail")}</small></span>
    </button> : <GuideFooter />}
  </main>;
}

setDocumentLanguage();
document.title = `${t(updated ? "welcomeUpdated" : "welcomeIntro")} · OpenCode Browser`;
createRoot(document.getElementById("root")!).render(<Welcome />);
