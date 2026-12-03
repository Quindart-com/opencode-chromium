import { useEffect, useRef, useState } from "react";
import { browser } from "wxt/browser";
import { t } from "../../i18n";
import { dismissStoreReview, storeReviewInvitation } from "../../store-review";
import { sendMessage, sendMessageShared } from "./api";
import "./repository-star.css";

type Reply = { result?: { state: "starred" | "unstarred" | "unavailable"; account?: string } };
type Phase = "hidden" | "ready" | "saving" | "thanks" | "website";
const pendingKey = "pendingRepositoryStar";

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

async function takeConfirmation(account: string) {
  const entry = (await browser.storage.session.get(pendingKey))[pendingKey] as { account?: string; expires?: number } | undefined;
  if (!entry) return false;
  await browser.storage.session.remove(pendingKey);
  return entry.account === account && typeof entry.expires === "number" && entry.expires > Date.now();
}

export default function RepositoryStar() {
  const [phase, setPhase] = useState<Phase>("hidden");
  const [account, setAccount] = useState("");
  const sequence = useRef(0);
  const busy = useRef(false);
  const lastAccount = useRef("");

  useEffect(() => {
    async function refresh() {
      if (document.hidden || busy.current) return;
      const request = ++sequence.current;
      const reply = await sendMessageShared<Reply>({ type: "GET_REPOSITORY_STAR" }, 0).catch(() => null);
      if (sequence.current !== request) return;
      const result = reply?.result;
      const confirmed = result?.state === "starred" && result.account
        ? await takeConfirmation(result.account).catch(() => false) : false;
      if (sequence.current !== request) return;
      const sameAccount = lastAccount.current === result?.account;
      lastAccount.current = result?.account ?? "";
      setAccount(lastAccount.current);
      setPhase(previous => {
        if (result?.state === "unstarred" && result.account) return previous === "website" && sameAccount ? "website" : "ready";
        if (result?.state === "starred" && (confirmed || (previous === "thanks" && sameAccount))) return "thanks";
        return "hidden";
      });
    }
    void refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      ++sequence.current;
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  useEffect(() => {
    if (phase !== "thanks") return;
    const timer = window.setTimeout(() => setPhase("hidden"), 1700);
    return () => window.clearTimeout(timer);
  }, [phase]);

  async function star(event: React.MouseEvent<HTMLButtonElement>) {
    if (!event.nativeEvent.isTrusted || busy.current || phase !== "ready") return;
    busy.current = true;
    const request = ++sequence.current;
    setPhase("saving");
    try {
      // A toolbar popup can close while the request is in flight or while
      // the user is visiting GitHub. Celebrate only their confirmed action.
      await browser.storage.session?.set({ [pendingKey]: { account, expires: Date.now() + 15 * 60_000 } }).catch(() => {});
      const { result } = await sendMessage<Reply>({ type: "ADD_REPOSITORY_STAR", params: { account } });
      if (request !== sequence.current) return;
      if (result?.account !== account && result?.state === "unstarred" && result.account) {
        lastAccount.current = result.account;
        setAccount(result.account);
        setPhase("ready");
      } else if (result?.state === "starred") {
        void browser.storage.session?.remove(pendingKey).catch(() => {});
        setPhase(result.account === account ? "thanks" : "hidden");
      } else {
        setPhase("website");
      }
    } catch {
      if (request === sequence.current) setPhase("website");
    } finally {
      busy.current = false;
    }
  }

  if (phase === "hidden") return null;
  const glyph = <svg className="repository-star-glyph" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
    <path d="m12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.6-4.5 6.4-.9Z" />
  </svg>;
  if (phase === "thanks") return <span className="repository-star repository-star-thanks" role="status">
    {glyph}{t("githubStarThanks")}<span className="repository-star-confetti" aria-hidden="true"><i /><i /><i /><i /><i /><i /></span>
  </span>;
  if (phase === "website") return <a className="repository-star" href="https://github.com/Quindart-com/opencode-chromium" target="_blank" rel="noopener noreferrer">{glyph}{t("githubStarOpen")}</a>;
  return <button type="button" className="repository-star" onClick={star} disabled={phase === "saving"} aria-busy={phase === "saving"}
    title={t("githubStarAs", account)} aria-label={t("githubStarAs", account)}>{glyph}{t("githubStarAction")}</button>;
}
