import { z } from "zod";
import { BrowserRuntimeError } from "../../../core/errors.ts";
import { beforeDeadline,deadlineError } from "../../../shared/deadline.ts";
import { SourceMapResolver } from "../../../shared/source-maps.ts";
import { record } from "../../../shared/values.ts";
import { browserRequest } from "../../client.ts";
import { defineBrowserOperation,defineTabOperation,type BrowserOperationDependencies as Dependencies } from "../../operation-definition.ts";

const collectedTraceSchema = z.object({
  collecting: z.boolean().optional(),
  complete: z.boolean().optional(),
  overflowed: z.boolean().optional(),
  chunks: z.array(z.string()),
  eventCount: z.number(),
  chunkCount: z.number(),
});

function traceFailure(stage: "record" | "collect" | "analyze", error: unknown) {
  const upstream = record(error);
  if (upstream.details && record(upstream.details).diagnosticStage === stage) return error;
  const causeCode = String(upstream.code ?? "");
  const timedOut = causeCode === "TIMEOUT" || /timed?\s*out/i.test(error instanceof Error ? error.message : "");
  const code = timedOut ? "TRACE_TIMEOUT" : causeCode === "UNSUPPORTED_CAPABILITY" ? causeCode : `TRACE_${stage.toUpperCase()}_FAILED`;
  const message = timedOut ? `Performance trace timed out during ${stage}. Increase timeoutMs or record a shorter capture.` : {
    record: "Could not record a performance trace. Check that the Chromium tab is controlled and no other debugger is recording.",
    collect: "Could not collect the performance trace. Check the browser connection and try a shorter capture.",
    analyze: "Could not analyze the performance trace. Retry inspect with the recorded trace artifact and check the browser host connection.",
  }[stage];
  return new BrowserRuntimeError(message, {
    code, cause: error,
    uncertain: stage === "record" && upstream.uncertain === true,
    details: { diagnosticStage: stage, ...(causeCode === "RESULT_TOO_LARGE" ? { reason: causeCode } : {}) },
  });
}

function traceEvents(input: string, stage: "collect" | "analyze") {
  let data: unknown;
  try { data = JSON.parse(input); } catch { /* Invalid JSON uses the same trace error as an invalid shape. */ }
  const payload = Array.isArray(data) ? data : record(data).traceEvents;
  const events = stage === "collect" && Array.isArray(payload) ? payload.flat() : payload;
  if (!Array.isArray(events) || !events.some(event => typeof record(event).name === "string")) {
    throw new BrowserRuntimeError(
      stage === "collect" ? "The capture contained no readable trace events. Record again on a loaded Chromium tab." :
        "Artifact does not contain a valid performance trace. Use the traceArtifact returned by performance record.",
      { code: stage === "collect" ? "TRACE_EMPTY" : "TRACE_INVALID_ARTIFACT", details: { diagnosticStage: stage } },
    );
  }
  return events;
}

export function createEventOperations(dependencies: Dependencies, requestHost = browserRequest) {
  const { sessionParams, markProfileUsed, resolveSessionProfileId, targetProfileIdsForSession, extensionRequest, clearSessionCache, clearTabCache, ensureAttached, executeCdpRequest, cdp, activate, enableInspection, ensureConsoleCapture, compactDialogEvents, compactConsoleEvents, cdpParamsFromArgs, sleep, waitForPageReady, fetchConsoleSourceMaps, runtimeEvaluate } = dependencies;
  const recordingProfiles = new Set<string>();

  async function analyzeTrace(trace: string, profileId: string, timeoutMs: number, filters: { url?: string; insight?: string } = {}) {
    try {
      const analysis = record(await requestHost("diagnostics.traceAnalyze", { trace, ...filters }, { profileId, timeoutMs }));
      if (analysis.ok !== true || !Array.isArray(analysis.insights) || !Number(analysis.traceEventCount)) {
        throw new Error("The trace analyzer returned no usable results");
      }
      return analysis;
    } catch (error) {
      throw traceFailure("analyze", error);
    }
  }
  return {
      browser_enable_inspection: defineTabOperation({
        description: "Enable CDP Runtime, Log, Network, Page, DOM, and Accessibility inspection domains for a tab.",
        async execute(args, context) {
          await activate(context, args.tabId);
          await enableInspection(context, args.tabId);
          return { enabled: true, tabId: args.tabId };
        },
      }),

browser_console_logs: defineTabOperation({
        description: "Read compact captured console and log events from a Chromium tab.",
        args: {
          limit: z.number().int().positive().default(50),
          raw: z.boolean().default(false).describe("Return raw CDP payloads instead of compact grouped diagnostics."),
          includeStack: z.boolean().default(false).describe("Include full stack traces in compact output."),
          sourceMap: z.boolean().default(false).describe("Resolve source-mapped stack frames by fetching maps through the page context."),
        },
        async execute(args, context) {
          // Console capture needs the Runtime and Log domains. They are not
          // enabled for ordinary actions, so reading logs starts the capture.
          const captureStarted = await ensureConsoleCapture(context, args.tabId);
          const note = captureStarted ? { captureStarted: true } : {};
          const response = await extensionRequest(context, "getCdpEvents", {
            tabId: args.tabId,
            limit: args.limit,
            methods: ["Runtime.consoleAPICalled", "Log.entryAdded"],
          });
          if (!args.sourceMap) return { ...compactConsoleEvents(response, { raw: args.raw, includeStack: args.includeStack }), ...note };
          const resolver = new SourceMapResolver();
          await fetchConsoleSourceMaps(context, args.tabId, response?.events ?? [], resolver);
          return { ...compactConsoleEvents(response, { raw: args.raw, includeStack: args.includeStack, sourceMapped: true, resolver }), ...note };
        },
      }),
      browser_dialog_events: defineTabOperation({
        description: "Read captured JavaScript dialog lifecycle events from a controlled tab.",
        args: {
          limit: z.number().int().positive().default(50),
        },
        async execute(args, context) {
          const response = await extensionRequest(context, "getCdpEvents", {
            tabId: args.tabId,
            limit: args.limit,
            methods: ["Page.javascriptDialogOpening", "Page.javascriptDialogClosed"],
          });
          return compactDialogEvents(response);
        },
      }),
      browser_network_events: defineTabOperation({
        description: "Read captured Network.* CDP events from a Chromium tab.",
        args: {
          limit: z.number().int().positive().default(100),
        },
        async execute(args, context) {
          return await extensionRequest(context, "getCdpEvents", {
            tabId: args.tabId,
            limit: args.limit,
            methodPrefix: "Network.",
          });
        },
      }),
      browser_clear_events: defineTabOperation({
        description: "Clear captured CDP events for a Chromium tab.",
        execute: (args, context) => extensionRequest(context, "clearCdpEvents", { tabId: args.tabId }),
      }),
      browser_download_events: defineBrowserOperation({
        description: "Read download lifecycle events attributed to this browser session, optionally limited to one controlled tab.",
        args: {
          tabId: z.number().int().positive().optional(),
          limit: z.number().int().positive().default(100),
        },
        execute: (args, context) => extensionRequest(context, "getDownloadEvents", { tabId: args.tabId, limit: args.limit }),
      }),
      browser_clear_download_events: defineBrowserOperation({
        description: "Clear only this browser session's attributed download events, optionally limited to one controlled tab.",
        args: {
          tabId: z.number().int().positive().optional(),
        },
        execute: (args, context) => extensionRequest(context, "clearDownloadEvents", { tabId: args.tabId }),
      }),
      browser_cdp: defineTabOperation({
        description: "Run a raw Chrome DevTools Protocol command against a controlled tab.",
        args: {
          method: z.string().describe("CDP method, for example Runtime.evaluate"),
          params: z.record(z.string(), z.unknown()).optional().describe("CDP command parameters as an object."),
          paramsJson: z.string().optional().describe("CDP command parameters as a JSON object string. Use this if arbitrary object params are not exposed by the client."),
          timeoutMs: z.number().int().positive().optional(),
        },
        async execute(args, context) {
          if ((await extensionRequest(context, "getInfo")).engine === "gecko") throw new Error("unsupported_capability: raw CDP is Chromium-only");
          await ensureAttached(context, args.tabId, await resolveSessionProfileId(context));
          return await executeCdpRequest(context, args.tabId, args.method, cdpParamsFromArgs(args), args.timeoutMs);
        },
      }),
      browser_turn_end: defineBrowserOperation({
        description: "End the current browser turn by detaching debuggers and hiding cursors without closing tabs.",
        args: {},
        async execute(_args, context) {
          const results: Record<string, unknown> = {};
          for (const profileId of await targetProfileIdsForSession(context)) {
            results[profileId] = await browserRequest("turnEnded", sessionParams(context, { profile_id: profileId }), { profileId });
            const result = record(results[profileId]);
            if (!result.partial) clearSessionCache(context, profileId);
            else if (Array.isArray(result.tabs)) {
              for (const item of result.tabs) {
                const tab = record(item);
                if (tab.debuggerAttached === false && typeof tab.tabId === "number") clearTabCache(context, tab.tabId, profileId);
              }
            }
          }
          return { profiles: results };
        },
      }),
      browser_trace_record: defineTabOperation({
        description: "Record a CDP performance trace for a controlled tab and return computed insights.",
        args: {
          reload: z.boolean().default(true).describe("Reload the tab to include navigation in the trace."),
          waitUntil: z.enum(["none", "domcontentloaded", "load"]).default("load"),
          durationMs: z.number().int().positive().max(30000).optional().describe("Capture duration in milliseconds when reload is false."),
          timeoutMs: z.number().int().positive().default(60000),
        },
        async execute(args, context) {
          const profileId = await resolveSessionProfileId(context).catch((error: unknown) => { throw traceFailure("record", error); });
          markProfileUsed(context, profileId);
          if (recordingProfiles.has(profileId)) throw new BrowserRuntimeError("A performance recording is already active on this profile. Wait for it to finish.", {
            code: "TRACE_BUSY", details: { diagnosticStage: "record" },
          });
          const deadlineAt = Math.min(context.deadlineAt ?? Infinity, Date.now() + args.timeoutMs);
          const traceContext = { ...context, profileId, frameId: undefined, deadlineAt };
          const remaining = () => Math.max(1, deadlineAt - Date.now());
          const tabId = args.tabId;
          const atDeadline = { method: "trace", phase: "collect", executionState: "not_started" as const };
          let stage: "record" | "collect" = "record";
          let bufferCreated = false;
          let started = false;
          let endAttempted = false;
          let result;
          recordingProfiles.add(profileId);
          try {
            const info = await extensionRequest(traceContext, "getInfo");
            if (info.engine === "gecko") throw new BrowserRuntimeError("Performance recording requires a Chromium browser profile.", {
              code: "UNSUPPORTED_CAPABILITY", details: { diagnosticStage: "record" },
            });
            await extensionRequest(traceContext, "trace.begin", { tabId });
            bufferCreated = true;
            await cdp(traceContext, tabId, "Tracing.start", {
              transferMode: "ReportEvents",
              traceConfig: {
                recordMode: "recordContinuously",
                includedCategories: ["devtools.timeline", "loading", "navigation", "blink.user_timing", "performance", "blink.console"],
              },
            }, remaining());
            started = true;
            if (args.reload) {
              const timeOrigin = args.waitUntil === "none" ? undefined : await runtimeEvaluate(traceContext, tabId, "performance.timeOrigin", { userGesture: false });
              await extensionRequest(traceContext, "reloadTab", { tabId, bypassCache: false });
              await waitForPageReady(traceContext, tabId, args.waitUntil, remaining(), timeOrigin);
            } else {
              await beforeDeadline(() => sleep(args.durationMs ?? 3000), deadlineAt, { ...atDeadline, phase: "record" });
            }
            stage = "collect";
            if (Date.now() >= deadlineAt) throw deadlineError(atDeadline);
            endAttempted = true;
            await cdp(traceContext, tabId, "Tracing.end", {}, remaining());
            let collected = null;
            while (Date.now() < deadlineAt) {
              collected = collectedTraceSchema.parse(await beforeDeadline(() =>
                extensionRequest(traceContext, "trace.collect", { tabId, clear: false }), deadlineAt, atDeadline));
              if (collected.collecting === false) throw new Error("Trace buffer is unavailable");
              if (collected.complete) break;
              await sleep(Math.min(150, remaining()));
            }
            if (!collected?.complete) throw deadlineError(atDeadline);
            const traceJson = `[${collected.chunks.join(",")}]`;
            const events = traceEvents(traceJson, "collect");
            result = {
              recorded: true,
              tabId,
              trace: JSON.stringify(events),
              traceEventCount: events.length,
              chunkCount: collected.chunkCount,
              overflowed: collected.overflowed === true,
            };
          } catch (error) {
            throw traceFailure(stage, error);
          } finally {
            const cleanupContext = { ...traceContext, deadlineAt: Date.now() + 2000 };
            const clean = (operation: () => Promise<unknown>) => beforeDeadline(operation, cleanupContext.deadlineAt, atDeadline).catch(() => {});
            if (started && !endAttempted) await clean(() => cdp(cleanupContext, tabId, "Tracing.end", {}, 2000));
            if (bufferCreated) await clean(() => extensionRequest(cleanupContext, "trace.clear", { tabId }));
            recordingProfiles.delete(profileId);
          }
          try {
            return { ...await analyzeTrace(result.trace, profileId, Math.min(args.timeoutMs, 30000)), ...result };
          } catch (error) {
            const failure = record(error);
            return { ...result, analysisError: { code: failure.code, message: failure.message, details: failure.details } };
          }
        },
      }),
      browser_trace_analyze: defineBrowserOperation({
        description: "Analyze an existing performance trace JSON document into summary and insights.",
        args: {
          trace: z.string().describe("Concatenated Chrome tracing event JSON array."),
          url: z.string().optional(),
          insight: z.string().max(120).optional().describe("Filter results to a single insight id."),
          timeoutMs: z.number().int().positive().default(30000),
        },
        async execute(args, context) {
          traceEvents(args.trace, "analyze");
          const profileId = await resolveSessionProfileId(context).catch((error: unknown) => { throw traceFailure("analyze", error); });
          markProfileUsed(context, profileId);
          return analyzeTrace(args.trace, profileId, args.timeoutMs, { url: args.url, insight: args.insight });
        },
      }),
  };
}
