import { Component, Suspense, type ReactNode } from "react";
import { t } from "../../i18n";

export default class LazyRouteBoundary extends Component<{ children: ReactNode; onRetry: () => void }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (this.state.failed) return <div className="split-actions">
      <p className="help-note" role="alert">{t("assistanceStatusUnavailable")}</p>
      <button className="button" type="button" onClick={this.props.onRetry}>{t("retry")}</button>
    </div>;
    return <Suspense fallback={<p className="help-note" role="status">{t("loading")}</p>}>{this.props.children}</Suspense>;
  }
}
