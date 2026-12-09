import type { Browser,WxtBrowser } from "wxt/browser";

// Decides whether a controlled-tab operation may steal tab activation or
// window focus. Background automation must never activate the tab or bring
// its window forward, so the default is fully passive. Activation is only
// granted when a caller explicitly requests it.
export function resolveTabActivation(params: { foreground?: boolean; active?: boolean } = {}) {
  const foreground = params.foreground === true;
  const active = params.active === true || foreground;
  return { active, foreground };
}
export async function focusTab(chrome: Pick<WxtBrowser, "tabs" | "windows">, tabId: number, { active, foreground }: ReturnType<typeof resolveTabActivation>, readControlledTab: () => Promise<Browser.tabs.Tab>) {
  let activationFailed = false;
  if (active) {
    await readControlledTab();
    try { await chrome.tabs.update(tabId, { active: true }); }
    catch { activationFailed = true; }
  }
  let tab = await readControlledTab();
  if (foreground) {
    const { windowId } = tab;
    const window = await chrome.windows.update(windowId, { focused: true }).catch(error => {
      throw Object.assign(new Error("Could not focus the browser window", { cause: error }), { code: "WINDOW_FOCUS_FAILED" });
    });
    if (window?.focused !== true)
      throw Object.assign(new Error("The browser window did not gain focus"), { code: "WINDOW_FOCUS_FAILED" });
    tab = await readControlledTab();
    if (tab.windowId !== windowId)
      throw Object.assign(new Error("The tab moved before its window could be focused"), { code: "WINDOW_FOCUS_FAILED" });
  }
  const activationError = active && (activationFailed || tab.active !== true) ? "TAB_ACTIVATION_FAILED" as const : undefined;
  return { tab, activationError };
}
