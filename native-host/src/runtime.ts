#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { z } from "zod";
import { createParticipant,participantActive,participantBusy,participants,processAlive } from "../../src/control/leases.ts";
import { publishProfileRegistration,removeOwnedProfileRegistration,runtimeDirectory } from "../../src/control/state.ts";
import { errorMessage } from "../../src/core/errors.ts";
import { instanceIpcPath,isUnixSocketPath } from "../../src/shared/node-files.ts";
import { FrameDecoder,writeFrame } from "../../src/shared/node-framing.ts";
import { PRODUCT } from "../../src/shared/product.ts";
import { configureSite, siteEnabled, siteGrant } from "../../src/site-registry/client.ts";
import { communitySite } from "../../src/site-registry/catalog.ts";
import { requestOperationCatalog } from "../../src/site-registry/operation-catalog.ts";
import { normalizeProfileRegistration,readProfileRegistrations } from "../../src/shared/profile-registry.ts";
import type { ProfileHello } from "../../src/shared/rpc.ts";
import { telemetryEnvironment } from "../../src/shared/telemetry-schema.ts";
import { record } from "../../src/shared/values.ts";
import type { ReportDecision } from "./decisions/index.ts";
import { providerStatus } from "./decisions/settings.ts";
import type { createFirefoxHost } from "./firefox/backend.ts";
import { EmbedQueue,MemoryStore,embeddingEnabled } from "./memory/index.ts";
import { PatternSharing } from "./memory/pattern-sharing.ts";
import { memoryCommandSchema, sessionMemoryCommand } from "./memory/session-commands.ts";
import { configureNetworkFamilyFallback } from "./network-policy.ts";
import type { RelayState } from "./rpc-relay.ts";
import { RpcRelay } from "./rpc-relay.ts";
import { DISABLE_MODEL_ENV,getSemanticSettings } from "./semantic-settings.ts";
import { createUploadFiles } from "./uploads.ts";
import { createTelemetry,runtimeSample } from "./telemetry/index.ts";
import { decisionSample,embeddingModel } from "./telemetry/usage.ts";

const PLUGIN_NAME = PRODUCT.pluginId;
const PROTOCOL_VERSION = "1";
configureNetworkFamilyFallback();

const ipcPath = instanceIpcPath();
const nativeHostVersion = z.string().parse(record(JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as unknown).version);
const hostActivity = createParticipant(runtimeDirectory(), "host", nativeHostVersion);
const state: RelayState = { startedAt: new Date().toISOString(), ipcPath, profile: null, nativeHostVersion };
let activeProfileId: string | null = null;
let pendingProfileRegistration = Promise.resolve();
const telemetry = createTelemetry({ environment: () => state.profile, hostVersion: nativeHostVersion,
  allowed: async () => {
    // Chromium has no browser-level diagnostics grant. Firefox must confirm its
    // current permission for each upload, so a disconnected Firefox fails closed.
    const family = telemetryEnvironment(state.profile).browser_family;
    if (family === "chromium" || family === "edge" || family === "opera") return true;
    if (process.stdin.readableEnded || process.stdin.destroyed) return false;
    return record(await relay.requestExtension("telemetry.permission", {}, 1500)).allowed === true;
  } });
const reportDecision: ReportDecision = sample => telemetry.recordDecision(decisionSample(nativeHostVersion, sample), sample.usage);
let semantic: Promise<typeof import("./semantic-search.ts")> | undefined;
function loadSemantic() {
  return semantic ??= import("./semantic-search.ts").then(search => {
    search.configureEmbeddingDiagnostics(sample => telemetry.record(runtimeSample("embedding", nativeHostVersion, {
      ...sample, ...(sample.embedding_error ? { outcome: "failure",
        error_code: sample.embedding_error === "load_failed" ? "EMBEDDING_LOAD_FAILED" : "EMBEDDING_INFERENCE_FAILED" } : {}),
    })));
    return search;
  });
}

function reportEmbeddingState(source: "search" | "memory") {
  const settings = getSemanticSettings();
  const enabled = source === "search" ? settings.enabled && (process.env[DISABLE_MODEL_ENV] ?? process.env.OPENCODE_BROWSER_DISABLE_SEMANTIC_MODEL) !== "1" :
    Boolean(memoryQueue.embed && memoryStore?.captureState().enabled);
  telemetry.record(runtimeSample("embedding_state", nativeHostVersion, {
    embedding_source: source, embedding_enabled: enabled ? "enabled" : "disabled", embedding_model: embeddingModel(settings.modelId),
  }));
}

function reportMemoryState() {
  telemetry.record(runtimeSample("memory_state", nativeHostVersion, { memory_enabled: memoryStore?.captureState().enabled ? "enabled" : "disabled" }));
  reportEmbeddingState("memory");
}

function reportRegistryState(profile: string, previous?: { sharing: boolean; enabled: boolean }) {
  const sharing = Boolean(patterns?.grant(profile)), enabled = sharing && siteEnabled(profile);
  if (previous?.sharing !== sharing) telemetry.record(runtimeSample("registry_consent", nativeHostVersion, {
    registry_consent: sharing ? "contribution_enabled" : "contribution_disabled",
  }));
  if (previous?.enabled !== enabled) telemetry.record(runtimeSample("registry_consent", nativeHostVersion, {
    registry_consent: enabled ? "reads_enabled" : "reads_disabled",
  }));
  return { sharing, enabled };
}

function reportFeaturePreferences(profile: string) {
  try { reportMemoryState(); reportEmbeddingState("search"); reconcileSiteApis(profile); reportRegistryState(profile); }
  catch { /* A settings read cannot affect profile registration. */ }
}

async function registerProfile(profile: ProfileHello) {
  const previous = state.profile;
  const registration = normalizeProfileRegistration({
    ...profile,
    plugin: PLUGIN_NAME,
    protocolVersion: PROTOCOL_VERSION,
    connectionId: profile.connectionId ?? `${process.pid}-${state.startedAt}`,
    connectionGeneration: profile.connectionGeneration ?? 1,
    profileFingerprint: profile.profileFingerprint ?? profile.profileId,
    ipcPath,
    hostPid: process.pid,
    startedAt: state.startedAt,
    lastSeenAt: new Date().toISOString(),
  });
  if (!registration) throw new Error("Invalid browser registration");
  await publishProfileRegistration(registration);
  state.profile = { ...registration, uploadConsentVersion: profile.uploadConsentVersion };
  activeProfileId = profile.profileId;
  if (previous && previous.profileId !== profile.profileId) await removeOwnedProfileRegistration(previous);
  const decision = providerStatus();
  if (decision.ready) {
    if (decision.provider === "onejev-local") void import("./decisions/local-onejev-runtime.ts").then(({ warmLocalOneJev }) => warmLocalOneJev()).catch(() => {});
    else void import("./decisions/provider.ts").catch(() => {});
  }
  void telemetry.start(nativeHostVersion);
  memoryStore?.profiles.register(profile);
  reportFeaturePreferences(profile.profileId);
}

let memoryStore: MemoryStore | null = null;
const memoryQueue = new EmbedQueue({
  embed: embeddingEnabled() ? async texts => (await loadSemantic()).embedMemoryTexts(texts) : null,
  onResults: (rows, model, dims, embeddingProfile) => {
    if (!memoryStore) return;
    memoryStore.applyEmbeddings(rows, model, dims, embeddingProfile);
    if (model) memoryStore.writeMeta("model_id", model);
    if (Number.isInteger(dims)) memoryStore.writeMeta("dims", dims);
  },
});
if (embeddingEnabled()) memoryQueue.setQueryEmbedder(async (query) => {
  const result = await (await loadSemantic()).embedMemoryTexts([query]);
  return {
    vector: result?.vectors?.[0] ?? null,
    model: result?.model ?? null,
    dims: result?.dims ?? null,
    embeddingProfile: result?.embeddingProfile ?? null,
  };
});
try {
  memoryStore = new MemoryStore({ embedQueue: memoryQueue });
} catch (error) {
  log(`action memory unavailable: ${error instanceof Error ? error.message : String(error)}`);
}
let patterns: PatternSharing | null = null;
try {
  if (memoryStore) patterns = new PatternSharing(memoryStore.db, {
    disableReads: profile => configureSite(profile, false),
    tab: async (sessionId, tabId) => record(await relay.requestExtension("getTab", { sessionId, tabId, patternContext: true })),
    activeProfile: () => activeProfileId,
    recording: () => {
      const capture = memoryStore?.captureState();
      return capture?.enabled === true && !capture.paused;
    },
  });
} catch { log("Task pattern storage unavailable"); }
function reconcileSiteApis(profile: string) {
  if (!patterns?.consentScope(profile)) return;
  const reading = siteEnabled(profile);
  patterns.reconcileDestination(profile);
  // A profile with only one legacy setting on never gains the other silently;
  // the popup asks before turning the merged Site APIs setting back on.
  if (reading !== Boolean(patterns.grant(profile))) patterns.configure(profile, false);
}
const uploadFiles = createUploadFiles();
let firefoxHost: Promise<ReturnType<typeof createFirefoxHost>> | undefined;
const relay: RpcRelay = new RpcRelay({
  state,
  extensionWriter: (message: unknown) => writeFrame(process.stdout, message),
  onProfile(profile) {
    if (shutdownStarted) throw new Error("Native host is shutting down");
    const registration = pendingProfileRegistration.then(() => registerProfile(profile));
    pendingProfileRegistration = registration.catch(() => {});
    return registration;
  },
  admit: async () => { await hostActivity.enter(); return () => hostActivity.leave(); },
  canDisconnect: () => !participants(runtimeDirectory()).some(row => participantActive(row) && participantBusy(row)),
  connectionDetails: () => ({}),
  localHandler: async (method, params, fromExtension): Promise<unknown> => {
    if (method === "repositoryStar.confirm") {
      const { createRepositoryStar } = await import("./repository-star.ts");
      return createRepositoryStar().confirm();
    }
    if (method === "siteSettings.available") {
      const profile = activeProfileId;
      const input = z.strictObject({ site: communitySite }).safeParse(params);
      const grant = fromExtension && profile && patterns?.grant(profile) ? siteGrant(profile) : null;
      if (!profile || !grant || !input.success) return false;
      const current = await requestOperationCatalog(profile, grant, input.data.site, { timeoutMs: 2000 });
      return activeProfileId === profile && siteGrant(profile) === grant && Boolean(patterns?.grant(profile)) &&
        Boolean(current.operations?.length || (current.pendingToken && current.pending?.length));
    }
    if (["siteSettings.status", "siteSettings.configureApis", "siteSettings.configure", "siteSettings.sharePatterns", "siteSettings.enableMemory"].includes(method)) {
      const profile = activeProfileId;
      if (profile === null) throw Error("No active browser profile");
      reconcileSiteApis(profile);
      const consentScope = patterns?.consentScope(profile) ?? null;
      const wasSharing = Boolean(patterns?.grant(profile));
      const wasReading = wasSharing && siteEnabled(profile);
      const siteSettings = () => {
        const { enabled, sharing } = reportRegistryState(profile, { sharing: wasSharing, enabled: wasReading });
        return { enabled, sharing, mergedApisSupported: true, patternChoice: Boolean(patterns?.chosen(profile)),
          patternSharingSupported: Boolean(patterns), configured: Boolean(consentScope), consentScope };
      };
      if (method === "siteSettings.enableMemory") {
        if (!memoryStore) throw Error("Action Memory storage is unavailable.");
        const wasEnabled = memoryStore.captureState().enabled;
        const result = memoryStore.enable();
        if (!wasEnabled) reportMemoryState();
        siteSettings();
        return result;
      }
      if (method !== "siteSettings.status") {
        const enabled = z.boolean().parse(params.enabled);
        if (enabled) {
          if (method !== "siteSettings.configureApis")
            throw Object.assign(Error("Update the extension before enabling Site APIs."), { code: "SITE_APIS_UPDATE_REQUIRED" });
          if (!consentScope || consentScope !== params.consentScope)
            throw Error("Refresh the extension panel before enabling Site APIs.");
        }
        if (!patterns) throw Error("Action Memory storage is unavailable.");
        patterns.configure(profile, enabled, false, () => configureSite(profile, true, true));
      }
      return siteSettings();
    }
    if (method === "telemetry.extensionLifecycle") {
      const reason = z.strictObject({ reason: z.enum(["install", "update"]) }).safeParse(params);
      const release = state.profile?.extensionVersion;
      if (reason.success && release) telemetry.record(runtimeSample(reason.data.reason === "install" ? "extension_install" : "extension_update", release));
      return { ok: true };
    }
    const diagnosticsTelemetry = telemetry.handle(method, params);
    if (diagnosticsTelemetry !== undefined) {
      if (method === "telemetry.configure" && params.enabled === true && activeProfileId) {
        void telemetry.start(nativeHostVersion);
        reportFeaturePreferences(activeProfileId);
      }
      return diagnosticsTelemetry;
    }
    if (method.startsWith("firefox.")) {
      firefoxHost ??= import("./firefox/backend.ts").then(({ createFirefoxHost }) => createFirefoxHost({
        getProfile: () => state.profile, onEvent: (tabId, method, params) => {
          void relay.requestExtension("firefox.event", { tabId, method, params }).catch(() => {});
        },
      }));
      return (await firefoxHost)(method, params);
    }
    if (method.startsWith("uploads.")) return uploadFiles(method, params);
    if (method === "runtime.activity") {
      const idle = await relay.requestExtension("runtime.canReconnect", {}, 1500).catch(() => null);
      return { ...relay.activity(), extensionIdle: record(idle).idle === true, nativeHostVersion };
    }
    if (method.startsWith("decision.")) return (await import("./decisions/index.ts")).handleDecisionHostMethod(method, params, reportDecision);
    if (method === "semantic.rankPageUnits") {
      const [{ decisionSearch }, { rankInputSchema }, { rankPageUnits }] = await Promise.all([
        import("./decisions/search.ts"), import("./semantic-types.ts"), loadSemantic(),
      ]);
      const ranked = await decisionSearch(params, input => rankPageUnits(rankInputSchema.parse(input)), async () => {
        const result = await relay.requestExtension("decisionImage", params, 750);
        return typeof record(result).image === "string" ? String(record(result).image) : undefined;
      }, reportDecision);
      if (ranked !== undefined) return ranked;
    }
    if (method.startsWith("semantic.")) {
      const result = await (await loadSemantic()).handleSemanticHostMethod(method, params);
      if (method === "semantic.setSettings") { reportEmbeddingState("search"); reportEmbeddingState("memory"); }
      return result;
    }
    if (method.startsWith("visual.")) return (await import("./visual-map.ts")).handleVisualHostMethod(method, params);
    if (method.startsWith("diagnostics.")) return (await import("./diagnostics/index.ts")).handleDiagnosticsHostMethod(method, params);
    if (method.startsWith("memory.")) return handleMemoryHostMethod(method, params, fromExtension);
    return undefined;
  },
});

const patternTimer = setInterval(() => {
  if (relay.activity().pending === 0) void patterns?.flush().catch(() => {});
}, 60000);
patternTimer.unref();

async function handleMemoryHostMethod(method: string, input: unknown, fromExtension: boolean) {
  const params = memoryCommandSchema.parse(input);
  if (method === "memory.profiles") {
    const connected = readProfileRegistrations().filter(({ hostPid }) => hostPid && processAlive(hostPid));
    for (const profile of connected) memoryStore?.profiles.register(profile);
    const profiles = memoryStore?.profiles.list() ?? connected.map(({ profileId, profileLabel, browserName }) => ({ profileId, profileLabel, browserName }));
    return { currentProfileId: activeProfileId, profiles: profiles.map((profile: { profileId: string; }) => ({ ...profile, connected: connected.some((item) => item.profileId === profile.profileId) })) };
  }
  if (!memoryStore) {
    if (method === "memory.stats") {
      return { supported: false, enabled: false, health: "storage_unavailable", error: "No supported embedded SQLite runtime (bun:sqlite or node:sqlite)" };
    }
    return { error: "memory_storage_unavailable" };
  }
  if (method === "memory.stats" && fromExtension) return memoryStore.status(params);
  if (method === "memory.captureState") {
    const state = memoryStore.captureState();
    const patternGrant = activeProfileId && state.enabled && !state.paused ? patterns?.grant(activeProfileId) : null;
    return { ...state, ...(patternGrant ? { patternGrant } : {}) };
  }
  if (method === "memory.beginReadPattern") {
    if (!activeProfileId || !patterns || !params.sessionId || !params.tabId || typeof params.query !== "string") return null;
    const grant = patterns.grant(activeProfileId);
    if (!grant) return null;
    const profile = activeProfileId;
    return patterns.beginRead(profile, grant, params.sessionId, params.tabId, params.query);
  }
  if (method === "memory.confirmReadPattern") {
    const store = memoryStore, profileId = activeProfileId;
    if (patterns && profileId && params.patternTicket && params.sessionId && params.tabId && params.observedUrl)
      await patterns.confirm(profileId, params.patternTicket, params.sessionId, params.tabId, {
        url: params.observedUrl,
        // The enclosing confirmation owns the SQLite transaction.
        record: (site, task) => store._recordStep({ profileId, action: "read", hostname: site === "npm" ? "www.npmjs.com" : "news.ycombinator.com", target: { label: task }, success: true }).accepted,
      });
    return null;
  }
  if (method === "memory.beginPattern") {
    if (!activeProfileId || !patterns || !params.patternGrant || !params.sessionId || !params.tabId || !params.query) return null;
    return patterns.begin(activeProfileId, params.patternGrant, params.sessionId, params.tabId, params.query);
  }
  if (method === "memory.configure" || method === "memory.enable" || method === "memory.disable") {
    const previous = memoryStore.captureState().enabled;
    const result = method === "memory.configure" ? memoryStore.configure(params) : method === "memory.enable" ? memoryStore.enable() : memoryStore.disable();
    if (previous !== memoryStore.captureState().enabled) reportMemoryState();
    return result;
  }
  if (method === "memory.prune") return memoryStore.prune(params);
  if (method === "memory.pause") return memoryStore.pause();
  if (method === "memory.resume") return memoryStore.resume();
  if (method === "memory.recordStep") {
    const result = memoryStore.recordStep({ ...params, success: params.success ?? true, profileId: activeProfileId });
    if (result.accepted && params.success === true && !params.errorCode && activeProfileId && params.patternTicket && params.tabId && params.sessionId)
      await patterns?.confirm(activeProfileId, params.patternTicket, params.sessionId, params.tabId).catch(() => {});
    return result;
  }
  if (method === "memory.reindex") {
    if (!memoryQueue.embed) throw new Error("Memory embeddings are disabled by configuration");
    return memoryStore.reindex({ embed: memoryQueue.embed });
  }
  return sessionMemoryCommand(memoryStore, activeProfileId, method, input, params);
}

function log(message: string) {
  process.stderr.write(`[${PLUGIN_NAME}] ${message}\n`);
}

function cleanupSocketPath() {
  if (!isUnixSocketPath(ipcPath)) return;
  if (fs.existsSync(ipcPath)) fs.unlinkSync(ipcPath);
}

function createIpcServer() {
  cleanupSocketPath();

  const server = net.createServer((socket) => {
    relay.addClient(socket);

    const decoder = new FrameDecoder({
      onMessage: (message) => {
        relay.handleClientMessage(socket, message).catch((error) => {
          log(`client message failed: ${errorMessage(error)}`);
        });
      },
    });

    socket.on("data", (chunk) => {
      try {
        decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      } catch (error) {
        log(`client frame decode failed: ${errorMessage(error)}`);
        socket.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });

  server.listen(ipcPath, () => log(`listening on ${ipcPath}`));
  server.on("error", (error) => {
    log(`ipc server error: ${errorMessage(error)}`);
    process.exitCode = 1;
  });

  return server;
}

const server = createIpcServer();
let shutdownStarted = false;

function shutdownHost(reason: string|undefined, exitCode = 0) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  telemetry.beginShutdown();
  hostActivity.close();
  log(reason ?? "Native host shutting down");
  clearInterval(patternTimer);
  void pendingProfileRegistration.then(async () => {
    if (state.profile) await removeOwnedProfileRegistration(state.profile).catch(error => log(errorMessage(error)));
    relay.flushMemory();
    patterns?.close();
    memoryStore?.close();
    await telemetry.close();
  }).finally(() => {
    activeProfileId = null;
    relay.shutdown(reason);
    server.close(async () => {
      await (await firefoxHost?.catch(() => undefined))?.close();
      cleanupSocketPath();
      process.exit(exitCode);
    });
  });
  const forceExit = setTimeout(() => {
    cleanupSocketPath();
    process.exit(exitCode);
  }, 6000);
  forceExit.unref?.();
}

const nativeDecoder = new FrameDecoder({
  onMessage: (message) => {
    relay.handleExtensionMessage(message).catch((error) => {
      log(`extension message failed: ${errorMessage(error)}`);
    });
  },
});

process.stdin.on("data", (chunk) => {
  try {
    nativeDecoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  } catch (error) {
    log(`native frame decode failed: ${errorMessage(error)}`);
    process.exitCode = 1;
    process.stdin.destroy(error instanceof Error ? error : new Error(String(error)));
  }
});

process.stdin.on("end", () => shutdownHost("Browser extension disconnected"));
process.stdin.on("close", () => shutdownHost("Browser extension input closed"));
process.stdin.on("error", (error) => shutdownHost(`Browser extension input failed: ${errorMessage(error)}`, 1));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => shutdownHost(`Native host received ${signal}`));
}
