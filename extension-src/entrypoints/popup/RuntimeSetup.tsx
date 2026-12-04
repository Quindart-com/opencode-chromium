import { useState } from "react";
import { t } from "../../i18n";
import { runtimeSetupCommand } from "../../runtime-update";
import { sendMessage } from "./api";

export function useRuntimeSetupCopy() {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try { await navigator.clipboard.writeText(runtimeSetupCommand); setState("copied"); }
    catch { setState("failed"); }
  }
  return { copy, state, feedback: state === "idle" ? "" : t(state === "copied" ? "welcomeCopied" : "copyUnavailable") };
}

/** Older hosts cannot install the new controller through the update RPC. */
export default function RuntimeSetup() {
  const clipboard = useRuntimeSetupCopy();
  const [feedback, setFeedback] = useState(""), [reconnecting, setReconnecting] = useState(false);
  async function reconnect() {
    setReconnecting(true);
    try {
      const response = await sendMessage<{ result?: { reconnecting?: boolean }; error?: string }>({ type: "RECONNECT_NATIVE_HOST" });
      setFeedback(response.result?.reconnecting ? t("bridgeReconnecting") : response.error ?? t("actionUnavailable"));
    } catch { setFeedback(t("actionUnavailable")); }
    finally { setReconnecting(false); }
  }
  return <div className="runtime-setup">
    <p>{t("runtimeSetupHelp")}</p>
    <code className="update-command">{runtimeSetupCommand}</code>
    <div className="setup-actions">
      <button type="button" className="button button-primary" onClick={() => { setFeedback(""); void clipboard.copy(); }}>{t("copySetup")}</button>
      <button type="button" className="button" disabled={reconnecting} onClick={() => void reconnect()}>{t(reconnecting ? "bridgeReconnecting" : "reconnectBridge")}</button>
    </div>
    {(feedback || clipboard.feedback) && <p role="status">{feedback || clipboard.feedback}</p>}
  </div>;
}
