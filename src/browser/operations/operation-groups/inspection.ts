import { z } from "zod";
import type { BrowserContext } from "../../../core/tool-definition.ts";
import { record } from "../../../shared/values.ts";
import { browserRequest } from "../../client.ts";
import { defineTabOperation,type BrowserOperationDependencies as Dependencies } from "../../operation-definition.ts";
import { createFileInputOperation } from "../../uploads.ts";
import { focusExpression,interactionExpression } from '../interaction-helpers.ts';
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
  const { sessionParams, markProfileUsed, resolveSessionProfileId, cdp, enableCdpDomains, activate, pointCursor, shapePageSearchRanking, runtimeEvaluate, agentContextId, grantClipboardPermission, shouldRunVisualModel, captureVisualMapScreenshot, mergeVisualMapModelResult, performClick, focusWithPointer, domNodeClickExpression, domNodeEditableExpression, locatorTextExpression, insertTextAndVerify, fillFocusedEditable } = dependencies;
  type DomTarget = { nodeId: string } | { selector: string };
  const clip = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional();
  const scope = z.enum(["auto", "page", "viewport", "focused"]).default("auto");

  async function inspectionProfile(context: BrowserContext) {
    const profileId = await resolveSessionProfileId(context);
    markProfileUsed(context, profileId);
    return profileId;
  }

  async function clipboard(context: BrowserContext, tabId: number, expression: string) {
    await activate(context, tabId);
    await grantClipboardPermission(context, tabId);
    return runtimeEvaluate(context, tabId, expression, { timeoutMs: 5000, world: "page" });
  }

  async function pointAtTarget(context: BrowserContext, tabId: number, target: DomTarget, action: "click" | "text", mode?: "append" | "replace" | "focus") {
    await activate(context, tabId);
    const lookup = "nodeId" in target
      ? `agentNodeById(${JSON.stringify(target.nodeId)})`
      : `agentUnique(${JSON.stringify(target.selector)})`;
    const pinned = await runtimeEvaluate(context, tabId, interactionExpression(`
      const element = ${lookup};
      ${mode && mode !== "focus" ? `if (!editableKind(element, ${mode === "replace"}))
        agentFail('ELEMENT_NOT_INTERACTABLE', 'Target is not editable. Inspect it and choose the enabled text field.');` : ""}
      const nodeId = agentNodeId(element);
      // Cursor placement is optional. Locator resolution is authoritative.
      let point = null;
      try { point = hoverTarget(element); } catch {}
      return { nodeId, point };
    `));
    await pointCursor(context, tabId, pinned.point, action);
    return pinned.nodeId as string;
  }

  async function clickTarget(context: BrowserContext, tabId: number, locator: DomTarget) {
    const nodeId = await pointAtTarget(context, tabId, locator, "click");
    const { point: target, inputRoute } = await performClick(context, tabId, (trusted: boolean) => domNodeClickExpression(nodeId, { trusted }));
    return { clicked: true, tabId, ...locator, target, inputRoute };
  }

  async function editTarget(context: BrowserContext, tabId: number, locator: DomTarget, value: string, mode: "append" | "replace" | "focus") {
    const nodeId = await pointAtTarget(context, tabId, locator, "text", mode);
    const pressed = await focusWithPointer(context, tabId, () => domNodeClickExpression(nodeId, { trusted: true }));
    const expression = mode === "focus" ? focusExpression({ nodeId }) : domNodeEditableExpression(nodeId, {
      selectAll: mode === "replace", cursorAtEnd: mode === "append", includeSelect: mode === "replace",
    });
    const before = await runtimeEvaluate(context, tabId, expression).catch((error: unknown) => {
      if (!pressed) throw error;
      throw Object.assign(new Error("Pointer input ran, but the original edit target could not be prepared. Observe its current state before retrying.", { cause: error }), {
        code: "INPUT_VERIFICATION_FAILED", executionState: "unknown", uncertain: true, retryable: false,
      });
    });
    if (mode === "focus") return before;
    if (mode === "replace") return await fillFocusedEditable(context, tabId, before, value);
    const after = await insertTextAndVerify(context, tabId, before, value);
    return { typed: true, tabId, ...locator, length: value.length, kind: after.kind, valueLength: after.value.length, valueHash: after.valueHash };
  }

  return {
      browser_page_search: defineTabOperation({
        description: "Search the current page with local semantic retrieval (auto by default) and return only relevant actionable page units.",
        args: {
          query: z.string().describe("What to find on the page, such as 'checkout button' or 'repository danger zone'."),
          maxResults: z.number().int().positive().default(5),
          maxUnits: z.number().int().positive().default(700).describe("Maximum page units to extract before ranking."),
          embeddingCandidates: z.number().int().positive().default(120).describe("Maximum extracted units to embed before reranking."),
          rerankCandidates: z.number().int().positive().default(8).describe("Top embedding candidates to rerank with the local reranker."),
          detail: z.enum(["lean", "compact", "full", "debug"]).default("lean"),
          scope: scope.describe("Search the whole page, viewport, or focused surface such as a dialog. Auto prefers focused surfaces."),
          selector: z.string().optional().describe("Restrict search to a CSS selector root."),
          containerNodeId: z.string().optional().describe("Restrict search to a node ID from browser_page_search, browser_visual_map, or browser_dom_snapshot."),
          clip: clip.describe("Restrict candidates to a viewport clip rectangle."),
          mode: z.enum(["auto", "semantic", "lexical", "deep", "snowflake", "hybrid"]).default("auto").describe("Retrieval strategy. Auto = lexical first, escalating to the active semantic model. Semantic = always the active adaptive embedding model (snowflake is a deprecated alias). Deep = Qwen embedding + reranker."),
          timeoutMs: z.number().int().positive().default(120000),
        },
        async execute(args, context) {
          const profileId = await inspectionProfile(context);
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
          return shapePageSearchRanking({
            observation: page.observation, url: page.url,
            title: page.title,
            query: args.query,
            scope: page.scope,
            totalCandidates: page.totalCandidates,
            truncated: page.truncated,
            ...record(ranking),
          }, args.detail);
        },
      }),
      browser_visual_map: defineTabOperation({
        description: "Return lean visual UI boxes for visible controls and containers without screenshot payloads.",
        args: {
          query: z.string().optional().describe("Optional target such as 'save button' or 'settings dialog'. Matching only affects ordering."),
          scope: scope.describe("Map the whole page, viewport, or focused surface such as a dialog. Auto prefers focused surfaces."),
          selector: z.string().optional().describe("Restrict mapping to a CSS selector root."),
          nodeId: z.string().optional().describe("Restrict mapping to a node ID from a previous browser_page_search, browser_visual_map, or browser_dom_snapshot call."),
          clip: clip.describe("Restrict mapping to a viewport clip rectangle."),
          maxResults: z.number().int().positive().default(80),
          detail: z.enum(["lean", "debug"]).default("lean"),
          vision: z.enum(["auto", "off", "force"]).default("auto").describe("Optional local screenshot detector. Auto only runs when DOM mapping finds no elements."),
          labels: z.array(z.string()).optional().describe("Candidate labels for the optional screenshot detector."),
          timeoutMs: z.number().int().positive().default(120000),
        },
        async execute(args, context) {
          const profileId = await inspectionProfile(context);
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
          return map;
        },
      }),
      browser_page_inspect: defineTabOperation({
        description: "Return focused zoom-in DOM context for a page-search node ID or CSS selector.",
        args: {
          nodeId: z.string().optional().describe("Node ID from browser_page_search or browser_dom_snapshot."),
selector: z.string().optional().describe("CSS selector to inspect when nodeId is not available."),
          depth: z.number().int().min(0).default(2),
          maxChildren: z.number().int().positive().default(30),
          maxText: z.number().int().positive().default(400),
          detail: z.enum(["lean", "compact", "full", "debug"]).default("lean").describe("Includes verbose target html and styles only with debug."),
        },
        async execute(args, context) {
          await inspectionProfile(context);
          return await runtimeEvaluate(context, args.tabId, pageInspectExpression(args), {
            timeoutMs: 30000,
            runtimeTimeoutMs: 5000,
          });
        },
      }),
      browser_dom_click: defineTabOperation({
        description: "Dispatch a click to an observed DOM node. Observe or assert to verify the page effect.",
        args: {
          nodeId: z.string(),
        },
        execute: ({ tabId, nodeId }, context) => clickTarget(context, tabId, { nodeId }),
      }),
      browser_dom_type: defineTabOperation({
        description: "Focus, append to, or replace text in a DOM node returned by browser_dom_snapshot.",
        args: {
          nodeId: z.string(),
          text: z.string(),
          mode: z.enum(["append", "replace", "focus"]).default("append"),
        },
        execute: ({ tabId, nodeId, text, mode }, context) => editTarget(context, tabId, { nodeId }, text, mode),
      }),
      browser_locator_count: defineTabOperation({
        description: "Count elements matching a CSS selector in a controlled tab.",
        args: {
          selector: z.string(),
        },
        async execute(args, context) {
          const count = await runtimeEvaluate(context, args.tabId, `(() => { const selector = ${JSON.stringify(args.selector)}; try { return document.querySelectorAll(selector).length; } catch (error) { throw new Error('Invalid selector: ' + selector + ': ' + error.message); } })()`);
          return { count };
        },
      }),
      browser_locator_click: defineTabOperation({
        description: "Dispatch a click to a unique CSS match. Use an observation or assertion to verify the page effect.",
        args: {
          selector: z.string(),
        },
        execute: ({ tabId, selector }, context) => clickTarget(context, tabId, { selector }),
      }),
      browser_locator_fill: defineTabOperation({
        description: "Focus, append to, or replace the editable element identified by a unique CSS match.",
        args: {
          selector: z.string(),
          value: z.string(),
          mode: z.enum(["append", "replace", "focus"]).default("replace"),
        },
        execute: ({ tabId, selector, value, mode }, context) => editTarget(context, tabId, { selector }, value, mode),
      }),
      browser_locator_text: defineTabOperation({
        description: "Read text from a current nodeId or a unique CSS match in the selected frame.",
        args: {
          selector: z.string().optional(),
          nodeId: z.string().optional(),
        },
        execute: (args, context) => {
          if (!args.nodeId && !args.selector) throw new Error("Text extraction requires a nodeId or selector.");
          return runtimeEvaluate(context, args.tabId, locatorTextExpression(args), { userGesture: false });
        },
      }),
      browser_set_file_input: createFileInputOperation({ cdp, enableCdpDomains, agentContextId }),
      browser_clipboard_read_text: defineTabOperation({
        description: "Read plain text from the browser clipboard in a controlled tab context.",
        async execute(args, context) {
          const text = await clipboard(context, args.tabId, "navigator.clipboard.readText()");
          return { text };
        },
      }),
      browser_clipboard_write_text: defineTabOperation({
        description: "Write plain text to the browser clipboard in a controlled tab context.",
        args: {
          text: z.string(),
        },
        async execute(args, context) {
          await clipboard(context, args.tabId, `navigator.clipboard.writeText(${JSON.stringify(args.text)})`);
          return { written: true, length: args.text.length };
        },
      }),
  };
}
