import { z } from "zod";
import { record } from "../../../shared/values.ts";
import { browserRequest } from "../../client.ts";
import { defineBrowserOperation,type BrowserOperationDependencies as Dependencies } from "../../operation-definition.ts";
import { createFileInputOperation } from "../../uploads.ts";
import { focusExpression } from '../interaction-helpers.ts';
import { pageInspectExpression,visualMapExpression } from '../inspection-expressions.ts';
import { pageStateExpression } from '../page-state.ts';
import { pageSearchUnitsExpression } from '../snapshot-expressions.ts';

export async function freshSearch<P extends { observation?: unknown }, R>(capture: () => Promise<P>, rank: (page: P) => Promise<R>, state: () => Promise<unknown>) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const page = await capture(), ranking = await rank(page);
    const current = record(await state()), observed = record(page.observation);
    if (current.documentId === observed.documentId && current.revision === observed.revision && current.focusedRoot === observed.focusedRoot) return { page, ranking };
  }
  throw Object.assign(new Error("Page changed during search ranking. Observe it again."), { code: "STALE_OBSERVATION", uncertain: false, retryable: false, executionState: "not_started" });
}

export function createInspectionOperations(dependencies: Dependencies) {
  const { sessionParams, markProfileUsed, resolveSessionProfileId, cdp, enableCdpDomains, activate, pointCursor, resolveCursorPoint, stringify, shapePageSearchRanking, runtimeEvaluate, agentContextId, grantClipboardPermission, shouldRunVisualModel, captureVisualMapScreenshot, mergeVisualMapModelResult, performClick, focusWithPointer, domNodeClickExpression, domNodeEditableExpression, selectorClickExpression, selectorEditableExpression, selectorTextExpression, insertTextAndVerify, fillFocusedEditable } = dependencies;
  return {
      browser_page_search: defineBrowserOperation({
        description: "Search the current page with local semantic retrieval (auto by default) and return only relevant actionable page units.",
        args: {
          tabId: z.number().int().positive(),
          query: z.string().describe("What to find on the page, such as 'checkout button' or 'repository danger zone'."),
          maxResults: z.number().int().positive().default(5),
          maxUnits: z.number().int().positive().default(700).describe("Maximum page units to extract before ranking."),
          embeddingCandidates: z.number().int().positive().default(120).describe("Maximum extracted units to embed before reranking."),
          rerankCandidates: z.number().int().positive().default(8).describe("Top embedding candidates to rerank with the local reranker."),
          detail: z.enum(["lean", "compact", "full", "debug"]).default("lean"),
          scope: z.enum(["auto", "page", "viewport", "focused"]).default("auto").describe("Search the whole page, viewport, or focused surface such as a dialog. Auto prefers focused surfaces."),
          selector: z.string().optional().describe("Restrict search to a CSS selector root."),
          containerNodeId: z.string().optional().describe("Restrict search to a node ID from browser_page_search, browser_visual_map, or browser_dom_snapshot."),
          clip: z.object({
            x: z.number(),
            y: z.number(),
            width: z.number(),
            height: z.number(),
          }).optional().describe("Restrict candidates to a viewport clip rectangle."),
          mode: z.enum(["auto", "semantic", "lexical", "deep", "snowflake", "hybrid"]).default("auto").describe("Retrieval strategy. Auto = lexical first, escalating to the active semantic model. Semantic = always the active adaptive embedding model (snowflake is a deprecated alias). Deep = Qwen embedding + reranker."),
          timeoutMs: z.number().int().positive().default(120000),
        },
        async execute(args, context) {
          const profileId = await resolveSessionProfileId(context);
          markProfileUsed(context, profileId);
          const strategy = args.mode === "hybrid" ? "deep" : args.mode === "snowflake" ? "semantic" : args.mode;
          const timeoutMs = Math.max(250, Math.min(args.timeoutMs, ["deep", "semantic"].includes(strategy) ? 120000 : 10000));
          const maxResults = Math.max(1, Math.min(args.maxResults, 100));
          const maxUnits = Math.max(1, Math.min(args.maxUnits, 1000));
          const embeddingCandidates = Math.max(1, Math.min(args.embeddingCandidates, strategy === "deep" ? 120 : 48));
          const { page, ranking } = await freshSearch(async () => runtimeEvaluate(context, args.tabId, pageSearchUnitsExpression({
            maxUnits,
            scope: args.scope,
            selector: args.selector,
            containerNodeId: args.containerNodeId,
            clip: args.clip,
          }), {
            timeoutMs: Math.min(timeoutMs, 30000),
            runtimeTimeoutMs: 5000,
          }), page => browserRequest("semantic.rankPageUnits", sessionParams(context, {
            profile_id: profileId,
            tabId: args.tabId,
            pageUrl: page.url,
            decisionState: page.decisionState,
            query: args.query,
            units: page.units,
            maxResults,
            mode: strategy,
            embeddingCandidates,
            rerankCandidates: args.rerankCandidates,
            pageFingerprint: `${page.decisionState}|${page.title}|${page.units.length}`,
          }), { profileId, timeoutMs }), () => runtimeEvaluate(context, args.tabId, pageStateExpression()));
          return stringify(shapePageSearchRanking({
            observation: page.observation, url: page.url,
            title: page.title,
            query: args.query,
            scope: page.scope,
            totalCandidates: page.totalCandidates,
            truncated: page.truncated,
            ...record(ranking),
          }, args.detail));
        },
      }),
      browser_visual_map: defineBrowserOperation({
        description: "Return lean visual UI boxes for visible controls and containers without screenshot payloads.",
        args: {
          tabId: z.number().int().positive(),
          query: z.string().optional().describe("Optional target such as 'save button' or 'settings dialog'. Matching only affects ordering."),
          scope: z.enum(["auto", "page", "viewport", "focused"]).default("auto").describe("Map the whole page, viewport, or focused surface such as a dialog. Auto prefers focused surfaces."),
          selector: z.string().optional().describe("Restrict mapping to a CSS selector root."),
          nodeId: z.string().optional().describe("Restrict mapping to a node ID from a previous browser_page_search, browser_visual_map, or browser_dom_snapshot call."),
          clip: z.object({
            x: z.number(),
            y: z.number(),
            width: z.number(),
            height: z.number(),
          }).optional().describe("Restrict mapping to a viewport clip rectangle."),
          maxResults: z.number().int().positive().default(80),
          detail: z.enum(["lean", "debug"]).default("lean"),
          vision: z.enum(["auto", "off", "force"]).default("auto").describe("Optional local screenshot detector. Auto only runs when DOM mapping finds no elements."),
          labels: z.array(z.string()).optional().describe("Candidate labels for the optional screenshot detector."),
          timeoutMs: z.number().int().positive().default(120000),
        },
        async execute(args, context) {
          const profileId = await resolveSessionProfileId(context);
          markProfileUsed(context, profileId);
          let map = await runtimeEvaluate(context, args.tabId, visualMapExpression(args), {
            timeoutMs: 30000,
            runtimeTimeoutMs: 5000,
          });
          if (shouldRunVisualModel(args, map)) {
            try {
              const screenshot = await captureVisualMapScreenshot(context, args.tabId, args, map);
              const visual = await browserRequest("visual.mapScreenshot", sessionParams(context, {
                profile_id: profileId,
                imageBase64: screenshot.base64,
                mimeType: "image/png",
                query: args.query ?? null,
                labels: args.labels,
                maxResults: args.maxResults,
                force: args.vision === "force",
              }), { profileId, timeoutMs: args.timeoutMs });
              map = mergeVisualMapModelResult(map, visual, screenshot.origin, args.detail);
            } catch (error) {
              if (args.detail === "debug") {
                map = {
                  ...map,
                  visualModel: {
                    used: false,
                    error: error instanceof Error ? error.message : String(error),
                  },
                };
              }
            }
          }
          return stringify(map);
        },
      }),
      browser_page_inspect: defineBrowserOperation({
        description: "Return focused zoom-in DOM context for a page-search node ID or CSS selector.",
        args: {
          tabId: z.number().int().positive(),
          nodeId: z.string().optional().describe("Node ID from browser_page_search or browser_dom_snapshot."),
selector: z.string().optional().describe("CSS selector to inspect when nodeId is not available."),
          depth: z.number().int().min(0).default(2),
          maxChildren: z.number().int().positive().default(30),
          maxText: z.number().int().positive().default(400),
          detail: z.enum(["lean", "compact", "full", "debug"]).default("lean").describe("Includes verbose target html and styles only with debug."),
        },
        async execute(args, context) {
          const profileId = await resolveSessionProfileId(context);
          markProfileUsed(context, profileId);
          const inspectArgs = args;
          return stringify(await runtimeEvaluate(context, args.tabId, pageInspectExpression(inspectArgs), {
            timeoutMs: 30000,
            runtimeTimeoutMs: 5000,
          }));
        },
      }),
      browser_dom_click: defineBrowserOperation({
        description: "Click a DOM node ID returned by browser_dom_snapshot.",
        args: {
          tabId: z.number().int().positive(),
          nodeId: z.string(),
        },
        async execute(args, context) {
          await activate(context, args.tabId);
          await pointCursor(context, args.tabId, await resolveCursorPoint(context, args.tabId, { nodeId: args.nodeId }), "click");
          const { point: target, inputRoute } = await performClick(context, args.tabId, (trusted: boolean) => domNodeClickExpression(args.nodeId, { trusted }));
          return stringify({ clicked: true, tabId: args.tabId, nodeId: args.nodeId, target, inputRoute });
        },
      }),
      browser_dom_type: defineBrowserOperation({
        description: "Focus, append to, or replace text in a DOM node returned by browser_dom_snapshot.",
        args: {
          tabId: z.number().int().positive(),
          nodeId: z.string(),
          text: z.string(),
          mode: z.enum(["append", "replace", "focus"]).default("append"),
        },
        async execute(args, context) {
          await activate(context, args.tabId);
          await pointCursor(context, args.tabId, await resolveCursorPoint(context, args.tabId, { nodeId: args.nodeId }), "text");
          await focusWithPointer(context, args.tabId, () => domNodeClickExpression(args.nodeId, { trusted: true }));
          if (args.mode === "focus") return stringify(await runtimeEvaluate(context, args.tabId, focusExpression({ nodeId: args.nodeId })));
          const before = await runtimeEvaluate(context, args.tabId, domNodeEditableExpression(args.nodeId, {
            selectAll: args.mode === "replace",
            cursorAtEnd: args.mode === "append",
            includeSelect: args.mode === "replace",
          }));
          if (args.mode === "replace") return stringify(await fillFocusedEditable(context, args.tabId, before, args.text));
          const after = await insertTextAndVerify(context, args.tabId, before, args.text);
          return stringify({ typed: true, tabId: args.tabId, nodeId: args.nodeId, length: args.text.length, kind: after.kind, valueLength: after.value.length, valueHash: after.valueHash });
        },
      }),
      browser_locator_count: defineBrowserOperation({
        description: "Count elements matching a CSS selector in a controlled tab.",
        args: {
          tabId: z.number().int().positive(),
          selector: z.string(),
        },
        async execute(args, context) {
          const count = await runtimeEvaluate(context, args.tabId, `(() => { const selector = ${JSON.stringify(args.selector)}; try { return document.querySelectorAll(selector).length; } catch (error) { throw new Error('Invalid selector: ' + selector + ': ' + error.message); } })()`);
          return stringify({ count });
        },
      }),
      browser_locator_click: defineBrowserOperation({
        description: "Click the first element matching a CSS selector in a controlled tab.",
        args: {
          tabId: z.number().int().positive(),
          selector: z.string(),
        },
        async execute(args, context) {
          await activate(context, args.tabId);
          await pointCursor(context, args.tabId, await resolveCursorPoint(context, args.tabId, { selector: args.selector }), "click");
          const { point: target, inputRoute } = await performClick(context, args.tabId, (trusted: boolean) => selectorClickExpression(args.selector, { trusted }));
          return stringify({ clicked: true, tabId: args.tabId, selector: args.selector, target, inputRoute });
        },
      }),
      browser_locator_fill: defineBrowserOperation({
        description: "Focus, append to, or replace the first editable element matching a CSS selector.",
        args: {
          tabId: z.number().int().positive(),
          selector: z.string(),
          value: z.string(),
          mode: z.enum(["append", "replace", "focus"]).default("replace"),
        },
        async execute(args, context) {
          await activate(context, args.tabId);
          await pointCursor(context, args.tabId, await resolveCursorPoint(context, args.tabId, { selector: args.selector }), "text");
          await focusWithPointer(context, args.tabId, () => selectorClickExpression(args.selector, { trusted: true }));
          if (args.mode === "focus") return stringify(await runtimeEvaluate(context, args.tabId, focusExpression({ selector: args.selector })));
          const before = await runtimeEvaluate(context, args.tabId, selectorEditableExpression(args.selector, {
            selectAll: args.mode === "replace",
            cursorAtEnd: args.mode === "append",
            includeSelect: args.mode === "replace",
          }));
          if (args.mode === "replace") return stringify(await fillFocusedEditable(context, args.tabId, before, args.value));
          const after = await insertTextAndVerify(context, args.tabId, before, args.value);
          return stringify({ typed: true, tabId: args.tabId, selector: args.selector, length: args.value.length, kind: after.kind, valueLength: after.value.length, valueHash: after.valueHash });
        },
      }),
      browser_locator_text: defineBrowserOperation({
        description: "Read text from the first element matching a CSS selector in a controlled tab.",
        args: {
          tabId: z.number().int().positive(),
          selector: z.string(),
        },
        async execute(args, context) {
          return stringify(await runtimeEvaluate(context, args.tabId, selectorTextExpression(args.selector)));
        },
      }),
      browser_set_file_input: createFileInputOperation({ cdp, enableCdpDomains, stringify, agentContextId }),
      browser_clipboard_read_text: defineBrowserOperation({
        description: "Read plain text from the browser clipboard in a controlled tab context.",
        args: {
          tabId: z.number().int().positive(),
        },
        async execute(args, context) {
          await activate(context, args.tabId);
          await grantClipboardPermission(context, args.tabId);
          const text = await runtimeEvaluate(context, args.tabId, "navigator.clipboard.readText()", { timeoutMs: 5000, world: "page" });
          return stringify({ text });
        },
      }),
      browser_clipboard_write_text: defineBrowserOperation({
        description: "Write plain text to the browser clipboard in a controlled tab context.",
        args: {
          tabId: z.number().int().positive(),
          text: z.string(),
        },
        async execute(args, context) {
          await activate(context, args.tabId);
          await grantClipboardPermission(context, args.tabId);
          await runtimeEvaluate(context, args.tabId, `navigator.clipboard.writeText(${JSON.stringify(args.text)})`, { timeoutMs: 5000, world: "page" });
          return stringify({ written: true, length: args.text.length });
        },
      }),
  };
}
