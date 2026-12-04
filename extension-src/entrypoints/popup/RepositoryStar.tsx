import { useEffect, useRef, useState } from "react";
import { browser } from "wxt/browser";
import { t } from "../../i18n";
import { dismissStoreReview, storeReviewInvitation } from "../../store-review";
import { sendMessage } from "./api";
import "./repository-star.css";

type Reply = { result?: { state: "added" | "already_starred" | "unavailable" } };
type Phase = "loading" | "hidden" | "ready" | "saving" | "thanks" | "website";

export function FooterInvitation({ children }: { children: React.ReactNode }) {
  const [reviewUrl, setReviewUrl] = useState<string | null>();
  useEffect(() => {
    let active = true;
    void storeReviewInvitation().then(url => { if (active) setReviewUrl(url); });
    return () => { active = false; };
  }, []);
  function dismiss(event: React.MouseEvent<HTMLElement>) {
    if (!event.nativeEvent.isTrusted) { event.preventDefault(); return; }
    const action = event.currentTarget;
    void dismissStoreReview().then(() => {
      if (document.activeElement === action || document.activeElement === document.body) {
        document.getElementById("footer-setup-guide")?.focus();
      }
      setReviewUrl(null);
    }).catch(() => {});
  }

  return <>{reviewUrl && <div className="store-review">
    <span>{t("storeReviewPrompt")}</span>
    <div className="store-review-actions">
      <a href={reviewUrl} target="_blank" rel="noopener noreferrer" onClick={dismiss}>{t("storeReviewOpen")}</a>
      <button type="button" onClick={dismiss}>{t("storeReviewDismiss")}</button>
    </div>
  </div>}{children}{reviewUrl === null && <RepositoryStar />}</>;
}

export default function RepositoryStar() {
  const [phase, setPhase] = useState<Phase>("loading");
  const busy = useRef(false);

  useEffect(() => {
    let active = true;
    void browser.storage.local.get("repositoryStarConfirmed").catch(() => ({})).then(result => {
      if (active) setPhase("repositoryStarConfirmed" in result && result.repositoryStarConfirmed === true ? "hidden" : "ready");
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (phase !== "thanks") return;
    const timer = window.setTimeout(() => setPhase("hidden"), 1700);
    return () => window.clearTimeout(timer);
  }, [phase]);

  async function star(event: React.MouseEvent<HTMLButtonElement>) {
    if (!event.nativeEvent.isTrusted || busy.current || phase !== "ready") return;
    busy.current = true;
    setPhase("saving");
    try {
      const { result } = await sendMessage<Reply>({ type: "CONFIRM_REPOSITORY_STAR" });
      setPhase(result?.state === "added" ? "thanks" : result?.state === "already_starred" ? "hidden" : "website");
    } catch {
      setPhase("website");
    } finally {
      busy.current = false;
    }
  }

  if (phase === "hidden" || phase === "loading") return null;
  const glyph = <svg className="repository-star-glyph" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
    <path d="m12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.6-4.5 6.4-.9Z" />
  </svg>;
  if (phase === "thanks") return <span className="repository-star repository-star-thanks" role="status">
    {glyph}{t("githubStarThanks")}<span className="repository-star-confetti" aria-hidden="true"><i /><i /><i /><i /><i /><i /></span>
  </span>;
  if (phase === "website") return <a className="repository-star" href="https://github.com/Quindart-com/opencode-chromium" target="_blank" rel="noopener noreferrer">{glyph}{t("githubStarOpen")}</a>;
  return <button type="button" className="repository-star" onClick={star} disabled={phase === "saving"} aria-busy={phase === "saving"}>{glyph}{t("githubStarAction")}</button>;
}
