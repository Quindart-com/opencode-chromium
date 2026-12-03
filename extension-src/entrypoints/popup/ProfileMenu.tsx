import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { memoryCall, type MemoryProfiles, type Profile } from "./api";
import Icon from "./Icon";

export default function ProfileMenu({ profile, connected, onRename }: { profile: Profile | null; connected: boolean; onRename: () => void }) {
  const [profiles, setProfiles] = useState<MemoryProfiles | null>(null);
  const [selected, setSelected] = useState(""), [feedback, setFeedback] = useState("");
  const [failed, setFailed] = useState(false), [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setProfiles(null); setFailed(false); setSelected("");
    if (connected) void memoryCall<MemoryProfiles>("memory.profiles").then(value => {
      if (!active) return;
      const rows = value.profiles.filter(row => row.connected);
      setProfiles(value); setSelected(rows.find(row => row.profileId === value.currentProfileId)?.profileId ?? rows[0]?.profileId ?? "");
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [connected, revision]);
  const rows = profiles?.profiles.filter(row => row.connected) ?? [];
  return <section className="profile-list">
    <p>{t("profileMenuHelp")}</p>
    {connected && !failed ? profiles ? <div role="radiogroup" aria-label={t("chooseProfile")}>
      {rows.map((row, index) => <button className="profile-option" type="button" role="radio" tabIndex={selected === row.profileId ? 0 : -1} aria-checked={selected === row.profileId} key={row.profileId} onClick={() => { setSelected(row.profileId); setFeedback(""); }} onKeyDown={event => {
        const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 :
          ["ArrowDown", "ArrowRight"].includes(event.key) ? (index + 1) % rows.length :
          ["ArrowUp", "ArrowLeft"].includes(event.key) ? (index + rows.length - 1) % rows.length : -1;
        if (next < 0) return;
        event.preventDefault(); setSelected(rows[next]!.profileId); setFeedback("");
        (event.currentTarget.parentElement?.children[next] as HTMLElement)?.focus();
      }}><span><strong>{row.profileId === profiles.currentProfileId ? profile?.profileLabel || row.profileLabel || t("thisBrowserShort") : row.profileLabel || row.browserName || t("profileNumber", String(index + 1))}</strong><small>{t(row.profileId === profiles.currentProfileId ? "thisBrowserShort" : "connectedBrowser")}</small></span>{selected === row.profileId && <Icon name="check" />}</button>)}
    </div> : <p role="status">{t("checking")}</p> : <div role="status">{t("profilesUnavailable")} {connected && <button className="text-button" onClick={() => setRevision(value => value + 1)}>{t("retry")}</button>}</div>}
    <div className="split-actions"><button className="button selector-copy" type="button" disabled={!selected} onClick={() => void navigator.clipboard.writeText(JSON.stringify({ profile: selected })).then(() => setFeedback(t("copySelectorReady")), () => setFeedback(t("clipboardUnavailable")))}>{t("copySelectorAction")}</button><button id="rename-profile" className="button" type="button" onClick={onRename}>{t("renameThisProfile")}</button></div>
    <p className="help-note">{t("profilePrivacy")}</p><p role="status" className="feedback">{feedback}</p>
  </section>;
}
