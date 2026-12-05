import { z } from "zod/mini";
import { telemetryPermission } from "../../telemetry-permission.ts";
import { BROWSER_CONTRACT_VERSION } from "../../../src/shared/product.ts";
import { maskIdentifier,normalizeProfileLabel,record } from "../../../src/shared/values.ts";
import { validVersion,versionNotice } from "../../version-status.ts";
import { NativeRpc } from "./native-rpc.ts";
import type { BackgroundRuntimeDependencies as Dependencies } from "./types.ts";
type ProfileState = { profileId: string; profileLabel: string | null };

export function publicProfile<T extends Record<string, unknown>>(profile: T | null | undefined) {
  if (!profile || typeof profile !== "object") return profile;
  const { profileId, profileIdMasked, ...rest } = profile;
  const masked = typeof profileId === "string" && profileId
    ? maskIdentifier(profileId)
    : (typeof profileIdMasked === "string" ? profileIdMasked : "");
  return { ...rest, profileIdMasked: masked };
}

export function sanitizeSemanticForPopup(semantic: unknown) {
  if (!semantic || typeof semantic !== "object") return semantic;
  const { cacheDir: _cacheDir, ...rest } = record(semantic);
  return rest;
}

export function createProfileRuntime(dependencies: Dependencies) {
  const { chrome, IS_FIREFOX, PROFILE_STORAGE_KEY, VERSION_REMINDER_KEY, hostStatus, storageGet, storageSet, broadcastNativeStatus, versionCheck, acceptReconciliationToken } = dependencies;
  const rpc = dependencies.rpc as NativeRpc;
  let profileStatePromise: Promise<ProfileState> | null = null;
  let announcedConnection = -1;
  let pendingLifecycle: "install" | "update" | undefined;
  function sendExtensionLifecycle() {
    if (!pendingLifecycle || announcedConnection !== rpc.connectionGeneration()) return;
    const reason = pendingLifecycle;
    pendingLifecycle = undefined;
    void rpc.request("telemetry.extensionLifecycle", { reason }).catch(() => { });
  }
  function recordExtensionLifecycle(reason: string) {
    if (reason !== "install" && reason !== "update") return;
    pendingLifecycle = reason;
    sendExtensionLifecycle();
  }
function randomProfileId() {
    if (globalThis.crypto?.randomUUID)
        return globalThis.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    globalThis.crypto?.getRandomValues?.(bytes);
    return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("") || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
function browserNameFromUserAgent() {
    if (IS_FIREFOX)
        return "Firefox";
    const userAgent = navigator.userAgent ?? "";
    if (/Edg\//.test(userAgent))
        return "Microsoft Edge";
    if (/OPR\//.test(userAgent))
        return "Opera";
    if (/Chrome\//.test(userAgent))
        return "Chromium";
    return "Chromium-based browser";
}
async function getProfileState(): Promise<ProfileState> {
    if (profileStatePromise)
        return profileStatePromise;
    profileStatePromise = (async () => {
        const stored = (await storageGet(PROFILE_STORAGE_KEY).catch((): Record<string, unknown> => ({})))?.[PROFILE_STORAGE_KEY];
        const profile = record(stored);
        const state = {
            profileId: typeof profile.profileId === "string" && profile.profileId.length > 0 ? profile.profileId : randomProfileId(),
            profileLabel: normalizeProfileLabel(profile.profileLabel),
        };
        await storageSet({ [PROFILE_STORAGE_KEY]: state }).catch(() => { });
        return state;
    })();
    return profileStatePromise;
}
async function setProfileLabel(label: unknown) {
    const current = await getProfileState();
    const next = { ...current, profileLabel: normalizeProfileLabel(label) };
    profileStatePromise = Promise.resolve(next);
    await storageSet({ [PROFILE_STORAGE_KEY]: next });
    await announceProfile().catch(() => { });
    return profileMetadata();
}
async function profileMetadata() {
    const profile = await getProfileState();
    const manifest = chrome.runtime.getManifest();
    const browserName = browserNameFromUserAgent();
    const versionPattern = IS_FIREFOX ? /Firefox\/(\d+(?:\.\d+)*)/ : browserName === "Microsoft Edge" ? /Edg\/(\d+(?:\.\d+)*)/ :
        browserName === "Opera" ? /OPR\/(\d+(?:\.\d+)*)/ : /Chrome\/(\d+(?:\.\d+)*)/;
    return {
        profileId: profile.profileId,
        profileIdMasked: maskIdentifier(profile.profileId),
        profileLabel: profile.profileLabel,
        browserName,
        browserVersion: navigator.userAgent?.match(versionPattern)?.[1] ?? null,
        extensionId: chrome.runtime.id,
        extensionVersion: manifest.version,
        browserContractVersion: BROWSER_CONTRACT_VERSION,
    };
}
async function announceProfile() {
    const generation = ++versionCheck.generation;
    const connection = rpc.connectionGeneration();
    const result = await rpc.request("profile.hello", { ...await profileMetadata(), uploadConsentVersion: 1, online: navigator.onLine }).catch(() => null);
    if (record(result).registered === true && connection === rpc.connectionGeneration()) {
        announcedConnection = connection;
        sendExtensionLifecycle();
    }
    const reminder = (await storageGet(VERSION_REMINDER_KEY).catch((): Record<string, unknown> => ({})))[VERSION_REMINDER_KEY] ?? null;
    if (generation !== versionCheck.generation || hostStatus.state !== "connected")
        return;
    hostStatus.versionReminder = z.object({ key: z.string(), until: z.number() }).safeParse(reminder).data ?? null;
    acceptReconciliationToken(result);
    applyHostVersions(result);
}
function applyHostVersions(value: unknown) {
    const result = record(value);
    hostStatus.versionChecked = true;
    hostStatus.unknownClientVersion = result?.unknownClientVersion === true;
    hostStatus.nativeHostVersion = validVersion(result?.nativeHostVersion);
    hostStatus.clientVersions = Array.isArray(result?.clientVersions) ? result.clientVersions.map(validVersion).filter((version): version is string => version !== null) : [];
    const compatibility = record(result?.browserCompatibility);
    if (typeof compatibility.compatible === "boolean") hostStatus.browserCompatible = compatibility.compatible;
    if (Number.isSafeInteger(compatibility.extensionContractVersion)) hostStatus.browserContractVersion = Number(compatibility.extensionContractVersion);
    if (Array.isArray(compatibility.runtimeContractVersions)) hostStatus.runtimeBrowserContractVersions = compatibility.runtimeContractVersions.filter((value): value is number => Number.isSafeInteger(value) && Number(value) > 0);
    broadcastNativeStatus();
}
rpc.register("host.versions", async (params) => { applyHostVersions(params); return {}; });
rpc.register("telemetry.permission", async () => {
    return { allowed: await telemetryPermission(IS_FIREFOX, () => chrome.permissions.getAll()) };
});
async function updateVersionBadge() {
    const notice = versionNotice(chrome.runtime.getManifest().version, hostStatus);
    if (!chrome.action?.setBadgeText)
        return;
    await chrome.action.setBadgeText({ text: notice && !notice.snoozed ? (notice.kind === "unknown" ? "?" : "!") : "" }).catch(() => { });
    await chrome.action.setBadgeBackgroundColor({ color: "#a86b00" }).catch(() => { });
}
  return { getProfileState, setProfileLabel, profileMetadata, publicProfile, sanitizeSemanticForPopup, announceProfile, recordExtensionLifecycle, applyHostVersions, updateVersionBadge };
}
