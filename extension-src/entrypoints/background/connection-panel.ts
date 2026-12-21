import type { NativeRpc } from "./native-rpc.ts";
import { runtimeSetupCommand } from "../../runtime-update.ts";

type Capabilities = { protocolVersion?: number; methods?: string[] };
const capabilityCache = new WeakMap<NativeRpc, { generation: number; value: Capabilities }>();

/** Connection controls are restricted to our panel, never content scripts or pages. */
export async function connectionPanelMessage(message: { type: string; params?: Record<string, unknown>; enabled?: unknown }, sender: { id?: string; tab?: { url?: string }; url?: string; frameId?: number }, dependencies: {
  extensionId: string; panelUrl?: string; rpc: NativeRpc; idle(): boolean; telemetryAllowed?(): Promise<boolean>; rememberRepositoryStar?(): Promise<void>;
  siteApiScope?(tabId: number, site: string): Promise<string | null>;
}) {
  const fromPanel = dependencies.panelUrl && sender.url === dependencies.panelUrl && (sender.frameId === undefined || sender.frameId === 0);
  const ownPanelTab = fromPanel && sender.tab?.url === dependencies.panelUrl && sender.frameId === 0;
  if (sender.id !== dependencies.extensionId || sender.tab && !ownPanelTab) throw new Error("Open connection controls from the extension panel");
  if (message.type === "CONFIRM_REPOSITORY_STAR") {
    if (!fromPanel) throw new Error("Open repository actions from the extension panel");
    const result = await dependencies.rpc.request("repositoryStar.confirm", {}, { timeoutMs: 16500 }) as { state?: string } | null;
    if (result?.state === "added" || result?.state === "already_starred") await dependencies.rememberRepositoryStar?.().catch(() => {});
    return result;
  }
  if (["SET_SITE_APIS", "SET_PATTERN_SHARING", "SET_SITE_SETTINGS", "ENABLE_MEMORY_WITH_PATTERNS"].includes(message.type) && !fromPanel)
    throw Error("Manage task sharing from the extension panel");
  if(message.type==="GET_SITE_SETTINGS") return dependencies.rpc.request("siteSettings.status",{}, {timeoutMs:2500});
  if (message.type === "GET_SITE_API_AVAILABILITY") {
    if (!fromPanel) throw Error("Check Site APIs from the extension panel");
    const { tabId, site } = message.params ?? {};
    if (typeof tabId !== "number" || !Number.isSafeInteger(tabId) || tabId < 1 || typeof site !== "string" || !site) return false;
    const scope = await dependencies.siteApiScope?.(tabId, site);
    if (!scope) return false;
    const generation = dependencies.rpc.connectionGeneration();
    const available = await dependencies.rpc.request("siteSettings.available", { site }, { timeoutMs: 2500 });
    return available === true && await dependencies.siteApiScope?.(tabId, site) === scope &&
      dependencies.rpc.connectionGeneration() === generation;
  }
  const consentScope = message.params?.consentScope;
  if (message.type === "SET_SITE_APIS") {
    if (typeof message.enabled !== "boolean") throw Error("Invalid Site APIs setting");
    return dependencies.rpc.request("siteSettings.configureApis", { enabled: message.enabled, consentScope }, { timeoutMs: 2500 });
  }
  if (message.type === "ENABLE_MEMORY_WITH_PATTERNS")
    return dependencies.rpc.request("siteSettings.enableMemory", { consentScope }, { timeoutMs: 2500 });
  if (message.type === "SET_SITE_SETTINGS" || message.type === "SET_PATTERN_SHARING") {
    if(typeof message.enabled!=="boolean") throw Error("Invalid site registry setting");
    return dependencies.rpc.request(message.type === "SET_PATTERN_SHARING" ? "siteSettings.sharePatterns" : "siteSettings.configure",{enabled:message.enabled, consentScope, ...(message.type === "SET_SITE_SETTINGS" && message.params?.includePackages === true ? { includePackages: true } : {})},{timeoutMs:2500});
  }
  if (message.type === "GET_TELEMETRY_SETTINGS" || message.type === "SET_TELEMETRY_SETTINGS") {
    if (message.type === "SET_TELEMETRY_SETTINGS" && typeof message.enabled !== "boolean") throw new Error("Diagnostics enabled must be a boolean");
    const result = await dependencies.rpc.request(message.type === "GET_TELEMETRY_SETTINGS" ? "telemetry.status" : "telemetry.configure",
      message.type === "GET_TELEMETRY_SETTINGS" ? {} : { enabled: message.enabled }, { timeoutMs: 2500 });
    return { ...(result && typeof result === "object" ? result : {}), browserAllowed: await dependencies.telemetryAllowed?.() ?? true };
  }
  const capabilities = async () => {
    const generation = dependencies.rpc.connectionGeneration?.();
    const cached = capabilityCache.get(dependencies.rpc);
    if (generation !== undefined && cached && cached.generation === generation) return cached.value;
    try {
      const value = await dependencies.rpc.request("control.capabilities", {}, { timeoutMs: 1500 }) as Capabilities;
      // A reconnect during the request makes the answer belong to a stale connection.
      if (generation !== undefined && dependencies.rpc.connectionGeneration() === generation) capabilityCache.set(dependencies.rpc, { generation, value });
      return value;
    } catch { return null; }
  };
  if (message.type === "GET_HARNESS_CONNECTIONS") {
    const snapshot = await dependencies.rpc.request("connections.list", {}, { timeoutMs: 2500 });
    const supported = await capabilities();
    if (supported?.protocolVersion !== 2 || !snapshot || typeof snapshot !== "object") return snapshot;
    const harnesses = supported.methods?.includes("control.harnesses")
      ? await dependencies.rpc.request("control.harnesses", {}, { timeoutMs: 5000 }).catch(() => null) : null;
    return { ...snapshot, controllerSupported: true, ...(Array.isArray(harnesses) ? { harnesses } : {}) };
  }
  if (message.type === "GET_RUNTIME_UPDATES") {
    const supported = await capabilities();
    if (supported?.protocolVersion === 2) return dependencies.rpc.request("control.status", {}, { timeoutMs: 2500 });
    const legacy = await dependencies.rpc.request("runtime.updateStatus", {}, { timeoutMs: 2500 }).catch(() => null);
    return { ...(legacy && typeof legacy === "object" ? legacy : {}),supported: false,controllerSupported: false,state: "bridge_required",
      reason: `Run ${runtimeSetupCommand} once to enable updates from the extension. Your current runtime remains available.` };
  }
  if (message.type === "SET_RUNTIME_UPDATES") {
    const supported = await capabilities();
    if (!supported?.methods?.includes("control.status")) return { supported: false,state: "bridge_required",reason: "Install the stable controller before changing update settings." };
    return dependencies.rpc.request("control.configure", { enabled: message.enabled });
  }
  if (message.type === "INSTALL_RUNTIME_UPDATE") {
    const supported = await capabilities();
    if (!supported?.methods?.includes("control.update")) return { id: "legacy-controller",kind: "update",state: "blocked",code: "bridge_required",updatedAt: Date.now() };
    return dependencies.rpc.request("control.update", message.params ?? {}, { timeoutMs: 3000 });
  }
  const actions: Record<string, string> = { START_HARNESS_RECONNECT: "control.reconnect", RUN_CONNECTION_DOCTOR: "control.diagnose", GET_LOCAL_ACTION: "control.job" };
  if (actions[message.type]) {
    const supported = await capabilities();
    if (!supported) return { id: "legacy-controller",kind: message.type === "START_HARNESS_RECONNECT" ? "reconnect" : "diagnose",state: "blocked",code: "bridge_required",updatedAt: Date.now() };
    return dependencies.rpc.request(actions[message.type]!, message.params ?? {}, { timeoutMs: 3000 });
  }
  if (!dependencies.idle() || !dependencies.rpc.idle()) throw new Error("Finish browser work before reconnecting. Your tabs and provider keys will stay saved.");
  if (message.type === "RECONNECT_NATIVE_HOST") { dependencies.rpc.reconnect(); return { reconnecting: true }; }
  if (message.type === "DISCONNECT_HARNESS") return dependencies.rpc.request("connections.disconnect", { id: message.params?.id }, { timeoutMs: 2500 });
  throw new Error("Unknown connection control");
}
