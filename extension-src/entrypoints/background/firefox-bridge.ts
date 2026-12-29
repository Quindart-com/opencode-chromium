import type { TabCdpRequest } from "../../../src/shared/cdp.ts";
import { beforeDeadline } from "../../../src/shared/deadline.ts";
import { record } from "../../../src/shared/values.ts";
import type { CommandParams } from "./command-schema.ts";
import { prepareJevScreenshot } from "./decision-image.ts";
import type { NativeRpc } from "./native-rpc.ts";
import type { AttachDependencies,TabOwner } from "./types.ts";

export function createFirefoxAttacher({ withTabLock, getTab, isBrowserInternalUrl, attachedTabs, chrome, rpc, generation, trackPending, verifyControlledTab }: AttachDependencies & {
  rpc: Pick<NativeRpc, "request">;
  verifyControlledTab(sessionId: string, tabId: number): Promise<unknown>;
}) {
  return (tabId: number, sessionId: string, deadlineAt = Date.now() + 10000) => withTabLock(tabId, async () => {
    const preflight = { tabId, method: "firefox.attach", phase: "preflight", executionState: "not_started" } as const;
    const innerDeadline = deadlineAt - 25;
    const epoch = generation?.(tabId);
    const tab = await beforeDeadline(async () => {
      await verifyControlledTab(sessionId, tabId);
      return getTab(tabId);
    }, innerDeadline, preflight);
    if (epoch !== generation?.(tabId)) throw new Error("Firefox attachment expired while the tab changed");
    if (isBrowserInternalUrl(tab.url)) throw new Error("Agents cannot control browser or extension UI");
    if (attachedTabs.has(tabId)) return {};
    const marker = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, "0")).join("");
    const inject = chrome.scripting.executeScript({ target: { tabId }, func: (value: string, expires: number) => {
      if (Date.now() >= expires) return false;
      document.documentElement.setAttribute("data-opencode-bidi-bridge", value);
      // Firefox has no CDP file chooser interception. Suppress the picker while
      // the controlled tab is attached; approved input.setFiles stays available.
      if (!globalThis.__opencodeFileGuard) {
        globalThis.__opencodeFileGuard = event => { if (event.composedPath().some(node => node instanceof HTMLInputElement && node.type === "file")) event.preventDefault(); };
        document.addEventListener("click", globalThis.__opencodeFileGuard, true);
      }
      return true;
    }, args: [marker, innerDeadline] });
    try {
      const installed = await beforeDeadline(() => inject, innerDeadline, preflight);
      if (installed.some(result => result.result === false) || epoch !== generation?.(tabId)) throw new Error("Firefox attachment expired during setup");
      await beforeDeadline(() => {}, innerDeadline, preflight);
      const task = rpc.request("firefox.attach", { tabId, marker, deadlineAt }, { timeoutMs: Math.max(1000, deadlineAt - Date.now() + 5000) }).then(async result => {
        if (Date.now() >= innerDeadline || epoch !== generation?.(tabId)) { await rpc.request("firefox.detach", { tabId }, { timeoutMs: 3000 }).catch(() => {}); throw new Error("Firefox attachment expired during setup"); }
        return result;
      });
      trackPending?.(tabId, task, "attach", "firefox.attach");
      await beforeDeadline(() => task, innerDeadline, { tabId, phase: "attach", method: "firefox.attach", executionState: "not_started" });
      attachedTabs.set(tabId, sessionId); return {};
    }
    finally {
      const removeGuard = !attachedTabs.has(tabId);
      // Only clean up this attempt's marker. A late script cannot remove
      // the guard installed by a newer attach.
      await beforeDeadline(() => chrome.scripting.executeScript({ target: { tabId }, func: (value: string, remove: boolean) => {
        if (document.documentElement.getAttribute("data-opencode-bidi-bridge") !== value) return;
        document.documentElement.removeAttribute("data-opencode-bidi-bridge");
        if (remove && globalThis.__opencodeFileGuard) {
          document.removeEventListener("click", globalThis.__opencodeFileGuard, true);
          delete globalThis.__opencodeFileGuard;
        }
      }, args: [marker, removeGuard] }), deadlineAt, { tabId, phase: "Firefox bridge cleanup" }).catch(() => {});
    }
  }, deadlineAt, "firefox.attach");
}

export async function detachFirefoxTab(chrome: AttachDependencies["chrome"], rpc: Pick<NativeRpc, "request">, tabId: number) {
  await rpc.request("firefox.detach", { tabId }, { timeoutMs: 3000 });
  const deadlineAt = Date.now() + 500;
  await beforeDeadline(() => chrome.scripting.executeScript({ target: { tabId }, func: (expires: number) => {
    if (Date.now() >= expires || !globalThis.__opencodeFileGuard) return;
    document.removeEventListener("click", globalThis.__opencodeFileGuard, true);
    delete globalThis.__opencodeFileGuard;
  }, args: [deadlineAt] }), deadlineAt, { tabId, phase: "remove Firefox file guard" }).catch(() => {});
}

export function registerDecisionImageCapture({ rpc, tabIdFromParams, ensureControlledTab, getTab, isBrowserInternalUrl, attachTab, requiredSessionId, sendCdpCommand }: {
  rpc: Pick<NativeRpc, "register" | "request">;
  tabIdFromParams(params: CommandParams): number;
  ensureControlledTab(params: CommandParams, tabId: number): Promise<TabOwner>;
  getTab: AttachDependencies["getTab"];
  isBrowserInternalUrl: AttachDependencies["isBrowserInternalUrl"];
  attachTab(tabId: number, sessionId: string): Promise<unknown>;
  requiredSessionId(params: CommandParams): string;
  sendCdpCommand: TabCdpRequest;
}) {
  rpc.register("decisionImage", async params => {
    const tabId = tabIdFromParams(params); await ensureControlledTab(params, tabId);
    const before = await getTab(tabId);
    if (before.url !== params.pageUrl || isBrowserInternalUrl(before.url)) return {};
    const settings = record(await rpc.request("decision.status", {}));
    if (!settings.ready || (settings.provider !== "openai-decisions" && settings.provider !== "jev" && settings.provider !== "onejev-local") || !settings.shareImages) return {};
    await ensureControlledTab(params, tabId);
    await attachTab(tabId, requiredSessionId(params));
    const stateExpression = "(()=>{let h=2166136261;for(const c of (document.body?.innerText??'').slice(0,32000))h=Math.imul(h^c.charCodeAt(0),16777619);return JSON.stringify([performance.timeOrigin,location.href,innerWidth,innerHeight,scrollX,scrollY,h])})()";
    const state = async () => {
      await ensureControlledTab(params, tabId);
      return (await sendCdpCommand(tabId, "Runtime.evaluate", { expression: stateExpression, returnByValue: true }, 250)).result?.value;
    };
    if (!params.decisionState || await state() !== params.decisionState) return {};
    await ensureControlledTab(params, tabId);
    const capture = await sendCdpCommand(tabId, "Page.captureScreenshot", { format: "jpeg", quality: 45 }, 750);
    const image = settings.provider === "jev" || settings.provider === "onejev-local" ? await prepareJevScreenshot(capture.data ?? "").catch(() => undefined) :
      capture.data && capture.data.length <= 399970 ? `data:image/jpeg;base64,${capture.data}` : undefined;
    const afterSettings = record(await rpc.request("decision.status", {}));
    if (!image || !afterSettings.ready || afterSettings.provider !== settings.provider || afterSettings.route !== settings.route || !afterSettings.shareImages || await state() !== params.decisionState || (await getTab(tabId)).url !== before.url) return {};
    await ensureControlledTab(params, tabId);
    return { image };
  });
}
