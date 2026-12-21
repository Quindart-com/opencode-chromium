import type { Browser,WxtBrowser } from "wxt/browser";
import { beforeDeadline } from "../../../src/shared/deadline.ts";
import { record } from "../../../src/shared/values.ts";
import type { CommandHealth } from "./command-health.ts";
import type { SendCdp } from "./frame-routing.ts";
import type { DebuggerDependencies,TraceBuffer } from "./types.ts";

export function createDebuggerAttacher({ withTabLock, attachedTabs, isBrowserInternalUrl, getTab, chrome, DEBUGGER_VERSION, errorMessage, sendCdpCommand, DEFAULT_CDP_TIMEOUT_MS, onAttached, generation, trackPending, keepAttached, verifyControlledTab, detachTab, cleanupTabs, needsDetach, lifetime }: Omit<DebuggerDependencies, "sendCdpCommand" | "verifyControlledTab"> & {
  sendCdpCommand: SendCdp;
  verifyControlledTab?(sessionId: string, tabId: number): Promise<{ tab?: Browser.tabs.Tab }>;
  detachTab(tabId: number): Promise<unknown>;
  cleanupTabs: Set<number>;
  needsDetach(tabId: number): boolean;
  lifetime: CommandHealth["lifetime"];
}) {
  return async function attachTab(tabId: number, sessionId: string, deadlineAt = Date.now() + DEFAULT_CDP_TIMEOUT_MS) {
  return withTabLock(tabId, async () => {
    const tabLifetime = lifetime(tabId);
    const innerDeadline = deadlineAt - 25;
    const verify = async () => {
      const epoch = generation?.(tabId);
      const verified = await beforeDeadline(() => verifyControlledTab?.(sessionId, tabId), innerDeadline, { tabId, method: "attach", phase: "authorization", executionState: "not_started" });
      const tab = verified?.tab ?? await beforeDeadline(() => getTab(tabId), innerDeadline, { tabId, method: "attach", phase: "preflight", executionState: "not_started" });
      if (isBrowserInternalUrl(tab.url)) throw new Error("Agents cannot control browser or extension UI");
      if (epoch !== generation?.(tabId)) throw new Error("Attachment expired while the tab changed");
    };
    await verify();
    if (needsDetach(tabId)) {
      if (keepAttached?.(tabId)) throw Object.assign(new Error("Handle the native dialog before reattaching."), { code: "DIALOG_OPEN" });
      await beforeDeadline(() => detachTab(tabId), innerDeadline, { tabId, method: "attach", phase: "detach" });
      await verify();
    }
    if (attachedTabs.has(tabId)) return {};
    const epoch = generation?.(tabId);
    let expired = false;
    try {
      await beforeDeadline(() => {}, innerDeadline, { tabId, method: "attach", phase: "attach", executionState: "not_started" });
      const task = Promise.resolve(chrome.debugger.attach({ tabId }, DEBUGGER_VERSION)).then(async () => {
        if (tabLifetime.closed) return;
        attachedTabs.set(tabId, sessionId);
        if (expired || epoch !== generation?.(tabId)) {
          // A successful native attach can outlive the RPC. Retain our record
          // until detach is acknowledged, so failed cleanup can be retried.
          cleanupTabs.add(tabId);
          if (!keepAttached?.(tabId)) await detachTab(tabId).catch(() => {});
        }
      });
      trackPending?.(tabId, task, "attach", "chrome.debugger.attach");
      await beforeDeadline(() => task, innerDeadline, { tabId, method: "attach", phase: "attach", executionState: "not_started" });
    } catch (error) {
      expired = true;
      if (/another debugger/i.test(errorMessage(error))) {
        throw new Error(`Cannot attach debugger to tab ${tabId}: another debugger is already attached`, { cause: error });
      }
      throw error;
    }
    if (generation && epoch !== generation(tabId)) throw new Error("Attachment expired while the tab changed");
    try {
      const dispatch = { deadlineAt: innerDeadline, ownerId: sessionId };
      await sendCdpCommand(tabId, "Page.enable", {}, dispatch);
      await sendCdpCommand(tabId, "Page.setInterceptFileChooserDialog", { enabled: true }, dispatch);
      await onAttached?.(tabId, innerDeadline);
      if (generation && epoch !== generation(tabId)) throw new Error("Attachment expired during setup");
    } catch (error) {
      if (!keepAttached?.(tabId) && attachedTabs.has(tabId)) {
        cleanupTabs.add(tabId);
        // The detach itself owns the raw promise and can finish past this RPC.
        const cleanup = detachTab(tabId).catch(() => {});
        await beforeDeadline(() => cleanup, deadlineAt - 5, { tabId, phase: "detach", method: "attach cleanup" }).catch(() => {});
      }
      throw error;
    }
    return {};
  }, deadlineAt, "attach", 0, true);
  };
}

export function createDebuggerDetacher({ chrome, commandHealth, attachedTabs, debuggerDetached, detachFirefox }: {
  chrome: WxtBrowser;
  commandHealth: CommandHealth;
  attachedTabs: Map<number, string>;
  debuggerDetached(tabId: number): void;
  detachFirefox?(tabId: number): Promise<unknown>;
}) {
  const detachingTabs = new Map<number, Promise<unknown>>();
  async function detachTab(tabId: number) {
    let task = detachingTabs.get(tabId);
    if (!task && !attachedTabs.has(tabId)) return {};
    if (!task) {
      const lifetime = commandHealth.lifetime(tabId);
      commandHealth.invalidate(tabId);
      task = Promise.resolve().then(async () => {
        if (lifetime.closed) return {};
        if (detachFirefox) await detachFirefox(tabId);
        else {
          try { await chrome.debugger.detach({ tabId }); }
          catch (error) {
            if (attachedTabs.has(tabId) && !/^(?:Debugger is not attached to the tab\b|No tab with id\b)/i.test(String(record(error).message ?? error))) throw error;
          }
        }
        if (!lifetime.closed) {
          debuggerDetached(tabId);
          commandHealth.recovered(tabId);
        }
        return {};
      }).finally(() => {
        if (detachingTabs.get(tabId) === task) detachingTabs.delete(tabId);
      });
      detachingTabs.set(tabId, task);
      commandHealth.track(tabId, task, "detach", detachFirefox ? "firefox.detach" : "chrome.debugger.detach");
    }
    return beforeDeadline(() => task, Date.now() + 2500, { tabId, phase: "detach", method: "detach" });
  }
  return { detachTab, isDetaching: (tabId: number) => detachingTabs.has(tabId), forgetDetach: (tabId: number) => detachingTabs.delete(tabId) };
}

// Leave space for the native JSON-RPC response envelope and its metadata.
const MAX_TRACE_BYTES = 30 * 1024 * 1024;
const traceEncoder = new TextEncoder();

export function installChromiumEvents({ chrome, cdpEventTabId, traceBuffers, MAX_TRACE_CHUNKS, recordCdpEvent }: {
  chrome: WxtBrowser;
  cdpEventTabId(source: Browser.debugger.Debuggee): number | null;
  traceBuffers: Map<number, TraceBuffer>;
  MAX_TRACE_CHUNKS: number;
  recordCdpEvent(source: Browser.debugger.Debuggee, method: string, params: object | undefined): void;
}) {
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = cdpEventTabId(source);
  if (tabId !== null && Number.isInteger(tabId)) {
    const buffer = traceBuffers.get(tabId);
    if (buffer && method === "Tracing.dataCollected") {
      if (params && "value" in params && Array.isArray(params.value)) {
        buffer.eventCount += params.value.length;
        for (const value of params.value) {
          if (buffer.overflowed || buffer.chunks.length >= MAX_TRACE_CHUNKS) {
            buffer.overflowed = true;
            break;
          }
          const chunk = typeof value === "string" ? value : JSON.stringify(value);
          const remaining = MAX_TRACE_BYTES - buffer.serializedBytes;
          // The wire encodes each chunk as a JSON string, including escapes.
          const bytes = chunk.length < remaining ? traceEncoder.encode(JSON.stringify(chunk)).byteLength + 1 : Infinity;
          if (bytes > remaining) {
            buffer.overflowed = true;
            break;
          }
          buffer.chunks.push(chunk);
          buffer.serializedBytes += bytes;
        }
      }
      return;
    }
    if (buffer && method === "Tracing.tracingComplete") {
      buffer.complete = true;
      if (params && "dataLossOccurred" in params && params.dataLossOccurred === true) buffer.overflowed = true;
      if (params && "timestamp" in params && typeof params.timestamp === "number") buffer.endTime = params.timestamp;
      return;
    }
  }
  recordCdpEvent(source, method, params);
});

}
