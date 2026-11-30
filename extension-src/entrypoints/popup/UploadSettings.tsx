import { useRef, useState } from "react";
import { t } from "../../i18n";
import { clearSharedMessages, sendMessage } from "./api";
import Icon from "./Icon";
import usePopupQuery from "./usePopupQuery";

export default function UploadSettings() {
  const query = usePopupQuery<{ allowWithoutConfirmation: boolean }>("GET_UPLOAD_SETTINGS", "result", true);
  const [saved, setSaved] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const saving = useRef(false);
  const allowed = saved ?? query.data?.allowWithoutConfirmation;
  async function choose(value: boolean) {
    if (saving.current || typeof allowed !== "boolean" || value === allowed) return;
    saving.current = true; setBusy(true); setFailed(false);
    try {
      const reply = await sendMessage<{ result?: { allowWithoutConfirmation: boolean }; error?: string }>({ type: "SET_UPLOAD_SETTINGS", allowWithoutConfirmation: value });
      if (reply.error || typeof reply.result?.allowWithoutConfirmation !== "boolean") throw Error();
      clearSharedMessages();
      setSaved(reply.result.allowWithoutConfirmation);
    } catch { setFailed(true); }
    finally { saving.current = false; setBusy(false); }
  }
  return <section className="upload-policy" aria-busy={query.state === "loading" || busy}>
    <h2 id="upload-question">{t("uploadQuestion")}</h2>
    {typeof allowed === "boolean" ? <div className="policy-choices" role="radiogroup" aria-labelledby="upload-question">
      {[false, true].map(value => <label className="policy-choice" key={String(value)}>
        <input type="radio" name="upload-policy" checked={allowed === value} disabled={busy}
          onChange={event => { if (event.nativeEvent.isTrusted) void choose(value); }} />
        <span><strong>{t(value ? "uploadsWithoutAsking" : "alwaysAskUploads")}</strong><small>{t(value ? "uploadRisk" : "uploadDefault")}</small></span>
        {allowed === value && <Icon name="check" size={16} />}
      </label>)}
    </div> : <p role="status">{t(query.state === "error" ? "settingsStatusUnavailable" : "loadingSettings")}
      {query.state === "error" && <button className="text-button" onClick={query.retry}>{t("retry")}</button>}</p>}
    {failed && <p role="alert" className="upload-error">{t("uploadSaveFail")}</p>}
  </section>;
}
