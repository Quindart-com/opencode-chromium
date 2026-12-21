import type { Browser } from "wxt/browser";
import { browser as chrome } from "wxt/browser";
import { telemetryPermission } from "../../telemetry-permission.ts";
import { siteApiHostname } from "../../site-api-host.ts";
import { versionNotice } from "../../version-status.ts";
import { connectionPanelMessage } from "./connection-panel.ts";
import { NativeRpc } from "./native-rpc.ts";
import { popupMessageSchema,uploadMessageSchema } from "./popup-schema.ts";
import type { BackgroundRuntimeDependencies as Dependencies } from "./types.ts";

const connectionMessages = new Set([
  "GET_SITE_SETTINGS", "GET_SITE_API_AVAILABILITY", "SET_SITE_APIS", "SET_SITE_SETTINGS", "SET_PATTERN_SHARING", "ENABLE_MEMORY_WITH_PATTERNS",
  "CONFIRM_REPOSITORY_STAR", "GET_TELEMETRY_SETTINGS", "SET_TELEMETRY_SETTINGS",
  "GET_HARNESS_CONNECTIONS", "DISCONNECT_HARNESS", "RECONNECT_NATIVE_HOST", "START_HARNESS_RECONNECT",
  "RUN_CONNECTION_DOCTOR", "INSTALL_RUNTIME_UPDATE", "GET_LOCAL_ACTION", "GET_RUNTIME_UPDATES", "SET_RUNTIME_UPDATES",
]);
const decisionMethods = new Map([
  ["GET_DECISION_SETTINGS", "decision.status"],
  ["SET_DECISION_SETTINGS", "decision.configure"],
  ["TEST_DECISION_CONNECTION", "decision.saveAndTest"],
  ["REMOVE_DECISION_KEY", "decision.removeKey"],
]);

export function createPopupRuntime(dependencies: Dependencies & { IS_FIREFOX: boolean }) {
  const rpc = dependencies.rpc as NativeRpc;
  const { hostStatus, updateVersionBadge, connectionIdle, errorMessage, storageSet, VERSION_REMINDER_KEY, profileMetadata, publicProfile, setProfileLabel, sanitizeSemanticForPopup, uploadConsent, cursorArrivalWaiters, cursorWaiterKey, currentCursorStates } = dependencies;
const statusPorts = new Set<Browser.runtime.Port>();
const POPUP_MEMORY_METHODS = new Set([
    "memory.profiles",
    "memory.stats",
    "memory.configure",
    "memory.enable",
    "memory.disable",
    "memory.prune",
    "memory.reindex",
]);
function broadcastNativeStatus() {
    void updateVersionBadge();
    const payload = { type: "NATIVE_STATUS", status: { ...hostStatus } };
    for (const port of statusPorts) {
        try {
            port.postMessage(payload);
        }
        catch {
            statusPorts.delete(port);
        }
    }
}
chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "popup-status")
        return;
    statusPorts.add(port);
    try {
        port.postMessage({ type: "STATUS_SNAPSHOT", status: { ...hostStatus } });
    }
    catch {
        statusPorts.delete(port);
        return;
    }
    port.onDisconnect.addListener(() => statusPorts.delete(port));
});
chrome.runtime.onMessage.addListener((value: unknown, sender, sendResponse) => {
    const parsed = popupMessageSchema.safeParse(value);
    if (!parsed.success) return false;
    const message = parsed.data;
    const reply = (work: Promise<unknown>, format: (value: unknown) => object = result => ({ result })) => {
        void work.then(value => sendResponse(format(value))).catch(error => sendResponse({ error: errorMessage(error) }));
        return true;
    };
    if (connectionMessages.has(message.type)) {
        return reply(connectionPanelMessage(message, sender, {
            extensionId: chrome.runtime.id, panelUrl: chrome.runtime.getURL("/popup.html"), rpc, idle: connectionIdle,
            telemetryAllowed: () => telemetryPermission(dependencies.IS_FIREFOX, () => chrome.permissions.getAll()),
            rememberRepositoryStar: () => chrome.storage.local.set({ repositoryStarConfirmed: true }),
            siteApiScope: async (tabId, site) => {
                const tab = await chrome.tabs.get(tabId).catch(() => null);
                return tab?.active && tab.incognito === false && !tab.pendingUrl && tab.url &&
                    siteApiHostname(tab.url) === site ? tab.url : null;
            },
        }));
    }
    if (["GET_UPLOAD_SETTINGS", "SET_UPLOAD_SETTINGS", "GET_UPLOAD_REQUEST", "RESOLVE_UPLOAD_REQUEST"].includes(message.type)) {
        const upload = uploadMessageSchema.safeParse(message);
        if (!upload.success) { sendResponse({ error: "Invalid upload request" }); return false; }
        uploadConsent.message(upload.data, sender).then((result: unknown) => sendResponse({ result })).catch((error: unknown) =>
            sendResponse({ error: errorMessage(error), code: error instanceof Error && "code" in error ? error.code : undefined }));
        return true;
    }
    if (message.type === "SNOOZE_VERSION_NOTICE") {
        const notice = versionNotice(chrome.runtime.getManifest().version, hostStatus);
        if (!notice) {
            sendResponse({ ok: true });
            return false;
        }
        const reminder = { key: notice.key, until: Date.now() + 7 * 86400000 };
        storageSet({ [VERSION_REMINDER_KEY]: reminder }).then(() => {
            hostStatus.versionReminder = reminder;
            broadcastNativeStatus();
            sendResponse({ ok: true });
        }).catch(() => sendResponse({ ok: false }));
        return true;
    }
    if (message.type === "MEMORY_CALL") {
        if (!message.method || !POPUP_MEMORY_METHODS.has(message.method)) {
            sendResponse({ ok: false, error: "Unsupported memory operation" });
            return false;
        }
        rpc.connect();
        rpc.request(message.method, message.method === "memory.enable" ? {} : message.params ?? {}, { timeoutMs: 60000 })
            .then((result) => sendResponse({ ok: true, result }))
            .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
        return true;
    }
    if (message.type === "GET_HOST_STATUS" || message.type === "GET_NATIVE_HOST_STATUS") {
        sendResponse({ status: hostStatus });
        return true;
    }
    if (message.type === "GET_PROFILE" || message.type === "GET_PROFILE_DETAILS") {
        return reply(profileMetadata(), profile => ({ profile: message.type === "GET_PROFILE" ? publicProfile(profile) : profile }));
    }
    if (message.type === "SET_PROFILE_LABEL") {
        return reply(setProfileLabel(message.label), profile => ({ profile: publicProfile(profile) }));
    }
    const decisionMethod = decisionMethods.get(message.type);
    if (decisionMethod) {
        const params = message.type === "TEST_DECISION_CONNECTION"
            ? { settings: message.settings, ...(message.apiKey ? { apiKey: message.apiKey } : {}) }
            : message.type === "SET_DECISION_SETTINGS" ? message.settings ?? {} : { usage: message.usage };
        return reply(rpc.request(decisionMethod, params));
    }
    const semanticResponse = (value: unknown) => ({ semantic: sanitizeSemanticForPopup(value) });
    if (message.type === "GET_SEMANTIC_SETTINGS") return reply(rpc.request("semantic.status", {}), semanticResponse);
    if (message.type === "GET_SEMANTIC_DIAGNOSTICS") return reply(rpc.request("semantic.cacheDiagnostics", {}), diagnostics => ({ diagnostics }));
    if (message.type === "SET_SEMANTIC_SETTINGS") {
        return reply(rpc.request("semantic.setSettings", {
            enabled: message.enabled === true,
            modelId: message.modelId,
            deepModelId: typeof message.deepModelId === "string" ? message.deepModelId : undefined,
            preload: message.preload === true,
            embeddingDims: message.embeddingDims,
            strategyPreference: message.strategyPreference,
            agentResultCount: message.agentResultCount,
            agentResultDetail: message.agentResultDetail,
        }), semanticResponse);
    }
    if (message.type === "PREPARE_SEMANTIC_MODEL" || message.type === "DELETE_SEMANTIC_MODEL") {
        const method = message.type === "PREPARE_SEMANTIC_MODEL" ? "semantic.prepareModel" : "semantic.deleteModel";
        return reply(rpc.request(method, { modelId: message.modelId }), semanticResponse);
    }
    if (message.type === "OPENCODE_CURSOR_ARRIVED") {
        const tabId = sender.tab?.id;
        const cursorId = typeof message.cursorId === "string" && message.cursorId.length > 0 ? message.cursorId : "default";
        const moveSequence = message.moveSequence;
        if (tabId !== undefined && Number.isInteger(tabId) && moveSequence !== undefined) {
            const waiter = cursorArrivalWaiters.get(cursorWaiterKey(tabId, cursorId, moveSequence));
            if (waiter)
                waiter();
        }
        sendResponse({ ok: true });
        return true;
    }
    if (message.type === "OPENCODE_GET_CURSOR_STATE") {
        const tabId = sender.tab?.id;
        const states = tabId !== undefined && Number.isInteger(tabId) ? currentCursorStates(tabId) : [];
        sendResponse({ state: states[0] ?? null, states });
        return true;
    }
    return false;
});
  return { broadcastNativeStatus };
}
