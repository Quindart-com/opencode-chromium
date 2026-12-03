import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { browser } from "wxt/browser";
import { setDocumentLanguage, t } from "../../i18n";
import type { UploadFile } from "../background/types";
import "./upload.css";

type UploadReview = { destination: string; files: UploadFile[]; expiresAt: number };
type Reply<T> = { result?: T; error?: string; code?: string };
type Phase = "loading" | "ready" | "saving" | "failed" | "expired" | "done";
const token = new URLSearchParams(location.search).get("token");

function fileSize(bytes: number) {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte"];
  let unit = 0, value = bytes;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return new Intl.NumberFormat(document.documentElement.lang, {
    style: "unit", unit: units[unit], unitDisplay: unit === 0 ? "long" : "short", maximumFractionDigits: 1,
  }).format(value);
}

function Attachment({ file }: { file: UploadFile }) {
  const [imageFailed, setImageFailed] = useState(false);
  const preview = !imageFailed && file.preview && /^data:image\/(?:png|jpeg|webp);base64,/i.test(file.preview);
  return <li className={preview ? "attachment has-preview" : "attachment"}>
    {preview && <img className="thumbnail" src={file.preview} alt={t("uploadPreview", file.name)} onError={() => setImageFailed(true)} />}
    <div className="attachment-info">
      <strong><bdi>{file.name}</bdi></strong>
      <span className="size">{fileSize(file.size)}</span>
      <details><summary>{t("uploadFileLocation")}</summary><p><bdi>{file.path}</bdi></p></details>
    </div>
  </li>;
}

function ConfirmUpload() {
  const [request, setRequest] = useState<UploadReview | null>(null);
  const [phase, setPhase] = useState<Phase>(token ? "loading" : "expired");
  const deciding = useRef(false);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!token) return;
    let active = true;
    async function load() {
      try {
        const reply: Reply<UploadReview> = await browser.runtime.sendMessage({ type: "GET_UPLOAD_REQUEST", token });
        if (!active) return;
        const review = reply?.result;
        if (reply?.error || !review?.files?.length || !review.destination || !Number.isFinite(review.expiresAt) || review.expiresAt <= Date.now()) {
          setPhase("expired");
          return;
        }
        setRequest(review);
        setPhase("ready");
      } catch {
        if (active) setPhase("expired");
      }
    }
    void load();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!request) return;
    function checkExpiry() {
      if (request && Date.now() >= request.expiresAt) {
        setPhase("expired");
        setRequest(null);
      }
    }
    const timer = window.setTimeout(checkExpiry, Math.max(0, request.expiresAt - Date.now()));
    document.addEventListener("visibilitychange", checkExpiry);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", checkExpiry); };
  }, [request]);

  useEffect(() => {
    if (phase === "ready" || phase === "failed") cancelButton.current?.focus();
    if (phase === "expired" || phase === "done") closeButton.current?.focus();
  }, [phase]);

  async function decide(allow: boolean) {
    if (deciding.current || !request || (phase !== "ready" && !(phase === "failed" && !allow))) return;
    if (request.expiresAt <= Date.now()) { setRequest(null); setPhase("expired"); return; }
    deciding.current = true;
    setPhase("saving");
    try {
      const reply: Reply<{ resolved: boolean }> = await browser.runtime.sendMessage({ type: "RESOLVE_UPLOAD_REQUEST", token, allow });
      if (reply?.code === "UPLOAD_REQUEST_UNAVAILABLE" || Date.now() >= request.expiresAt && !reply?.result?.resolved) {
        setRequest(null);
        setPhase("expired");
      } else if (reply?.result?.resolved === true && !reply.error) {
        setRequest(null);
        setPhase("done");
        window.close();
      } else {
        setPhase("failed");
      }
    } catch {
      setPhase(request.expiresAt <= Date.now() ? "expired" : "failed");
    } finally {
      deciding.current = false;
    }
  }

  const handleEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === "Escape" && event.isTrusted && !event.repeat) {
      if (phase === "ready" || phase === "failed") void decide(false);
      else if (phase !== "saving") window.close();
    }
  });
  useEffect(() => {
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, []);

  return <main className="sheet review">
    <header className="brand"><img src="/images/icon128.png" alt="" /><span>OpenCode Browser</span></header>
    <h1>{t("uploadTitle")}</h1>
    {phase === "loading" ? <div className="review-status" role="status"><strong>{t("uploadLoading")}</strong><p>{t("uploadLoadingDetail")}</p></div>
      : phase === "expired" || phase === "done" ? <>
        <div className="notice" role="status">
          <strong>{t(phase === "expired" ? "uploadExpiredTitle" : "uploadRecorded")}</strong>
          {phase === "expired" && <p>{t("uploadExpired")}</p>}
        </div>
        <button ref={closeButton} className="control close-window" onClick={() => window.close()}>{t("uploadClose")}</button>
      </> : request && <>
        <dl className="destination"><dt>{t("uploadDestination")}</dt><dd><bdi>{request.destination}</bdi></dd></dl>
        <p className="warning">{request.files.length === 1 ? t("uploadWarningOne") : t("uploadWarningMany", String(request.files.length))}</p>
        <ul className="attachments">{request.files.map((file, index) => <Attachment key={index} file={file} />)}</ul>
        <p className="expiry">{t("uploadExpiry")}</p>
        <div className="decision-feedback feedback error" role="alert">{phase === "failed" && t("uploadDecisionFailed")}</div>
        <div className="review-actions" aria-busy={phase === "saving"}>
          <button ref={cancelButton} className="control" disabled={phase === "saving"}
            onClick={event => { if (event.nativeEvent.isTrusted) void decide(false); }}>{t("uploadCancel")}</button>
          <button className="control primary" disabled={phase !== "ready"}
            onClick={event => { if (event.nativeEvent.isTrusted) void decide(true); }}>{t(phase === "saving" ? "uploadSaving" : "uploadAllow")}</button>
        </div>
      </>}
  </main>;
}

setDocumentLanguage();
document.title = `${t("uploadTitle")} · OpenCode Browser`;
createRoot(document.getElementById("root")!).render(<ConfirmUpload />);
