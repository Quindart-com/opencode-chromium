import type { Browser,WxtBrowser } from "wxt/browser";
import { VERIFIED_MOUSE_PRESS,type CdpMethod,type CdpParams,type CdpRequest,type CdpResult } from "../../../src/shared/cdp.ts";
import { beforeDeadline,deadlineError } from "../../../src/shared/deadline.ts";
import { pageException } from "../../../src/shared/page-error.ts";
import { record } from "../../../src/shared/values.ts";
import { readClickPressExpression,verifyClickPointExpression } from "../../../src/browser/operations/interaction-helpers.ts";
import type { CommandHealth } from "./command-health.ts";
import type { CommandParams } from "./command-schema.ts";
import { cursorState } from "./cursor-state.ts";
import type { CdpDispatch } from "./frame-routing.ts";
import { GESTURE_CLEANUP_TIMEOUT_MS, PressedInput } from "./gesture-cleanup.ts";
import type { BackgroundRuntimeDependencies as Dependencies, TabOwner } from "./types.ts";

const debuggerSetupMethods = new Set(["Page.enable", "Page.setInterceptFileChooserDialog", "Target.setAutoAttach", "Page.createIsolatedWorld", "Runtime.releaseObject"]);
const readMethods = new Set(["Page.getFrameTree", "Page.getLayoutMetrics", "Page.captureScreenshot", "DOM.describeNode", "DOM.getBoxModel", "DOM.getContentQuads", "DOM.getDocument", "DOM.getFrameOwner", "DOM.getNodeForLocation", "DOM.resolveNode", "Accessibility.getFullAXTree"]);

export function dispatchCdpCommand(
  chrome: WxtBrowser, commandHealth: CommandHealth, tabId: number, method: string, commandParams: object,
  { deadlineAt, onDispatch, verifyCurrent }: CdpDispatch, sessionId?: string, sendFirefoxCommand?: (timeoutMs: number) => Promise<unknown>,
) {
  const params = record(commandParams);
  const send = (method: string, params: Record<string, unknown>, notify?: CdpDispatch["onDispatch"]) => {
    const startedAt = Date.now();
    const lifetime = commandHealth.lifetime(tabId);
    const generation = lifetime.generation;
    const timeoutMs = deadlineAt - startedAt;
    if (timeoutMs <= 0) throw deadlineError({ tabId, method, phase: "authorization", executionState: "not_started" });
    const task = sendFirefoxCommand ? sendFirefoxCommand(timeoutMs) : new Promise<unknown>((resolve, reject) => {
      chrome.debugger.sendCommand({ tabId, ...(sessionId ? { sessionId } : {}) }, method, params, result => {
        const error = chrome.runtime.lastError;
        if (error)
          reject(Object.assign(new Error(error.message), /could not find (object|node)|no node with given id|cannot find context|no frame for given id|cannot find frame/i.test(error.message ?? "") ? { code: "STALE_TARGET", uncertain: false, executionState: "not_started" } : {}));
        else resolve(result ?? {});
      });
    });
    notify?.(params, task);
    return beforeDeadline(() => task, deadlineAt, { tabId, phase: "command", method, executionState: "unknown", dialogType: commandHealth.dialog(tabId)?.type }).catch(error => {
      // A timed-out read cannot use its late response. Keep all other raw
      // dispatches fenced, including arbitrary Runtime.evaluate calls.
      const setup = !sendFirefoxCommand && debuggerSetupMethods.has(method);
      if (record(error).code === "TIMEOUT" && !lifetime.closed && !readMethods.has(method) && !(setup && lifetime.detachedGeneration > generation))
        commandHealth.track(tabId, task, setup ? "debugger_setup" : "dispatch", method, startedAt);
      throw error;
    });
  };
  if (method !== VERIFIED_MOUSE_PRESS) return send(method, params, onDispatch);
  return (async () => {
    const { targetNodeId, contextId, ...press } = params;
    const { x, y, type, button } = press;
    const buttonIndex = ["left", "middle", "right"].indexOf(String(button));
    if (sendFirefoxCommand || typeof targetNodeId !== "string" || typeof contextId !== "number" || type !== "mousePressed" ||
        typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y) || buttonIndex === -1)
      throw new Error("Invalid verified mouse press");
    const token = crypto.randomUUID();
    const evaluate = async (expression: string) => {
      const result = record(await send("Runtime.evaluate", { expression, contextId, returnByValue: true }));
      if (result.exceptionDetails) throw pageException(result.exceptionDetails);
      return record(result.result).value;
    };
    // Authorize and publish the cursor first, then inspect the hit in the renderer.
    await evaluate(verifyClickPointExpression({ x, y, nodeId: targetNodeId }, { token, button: buttonIndex }));
    verifyCurrent?.();
    const result = await send("Input.dispatchMouseEvent", press, onDispatch);
    try {
      verifyCurrent?.();
      if (await evaluate(readClickPressExpression(token)) === true) return result;
    } catch { /* A dispatched press remains uncertain if ownership or the document changed. */ }
    throw Object.assign(new Error("Could not verify the pointer press reached the intended target. Observe the page before continuing."), {
      code: "CLICK_UNVERIFIED", executionState: "unknown", uncertain: true, retryable: false,
    });
  })();
}

export function createCdpRuntime(dependencies: Dependencies) {
  const { DEFAULT_CDP_TIMEOUT_MS, IS_FIREFOX, attachedTabs, chrome, record, beforeDeadline, commandHealth, queryTabs, tabIdFromParams, ensureControlledTab, verifyControlledTab, assertSessionUrl, getTab, firefoxFrameRouting, frameRouting, withTabLock, guardedCdp, uploadConsent, uploadTargetUrl, sendCdpCommand, cursorIdFromParams, finiteNumber, gestureAction, publishCursorState, partialDispatchError, attachTab, cursorStateByTabId, framePoint, cursorStatesForTab } = dependencies;
function commandTimeoutMs(params: CommandParams): number {
    const timeoutMs = params.timeoutMs ?? params.timeout_ms ?? DEFAULT_CDP_TIMEOUT_MS;
    return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_CDP_TIMEOUT_MS;
}
function sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
async function executeCdp(params: CommandParams) {
    const method = params.method;
    if (typeof method !== "string" || method.length === 0)
        throw new Error("Expected CDP method");
    if (method === VERIFIED_MOUSE_PRESS) throw new Error("Verified mouse presses require an input gesture");
    const tabId = tabIdFromParams(params);
    const deadlineAt = params.deadlineAt ?? Date.now() + commandTimeoutMs(params);
    // Commands that reach the debugger perform their live ownership check at dispatch.
    const { session, sessionId }: TabOwner = await ensureControlledTab(params, tabId, true, undefined,
        method === "Target.getTargets" || attachedTabs.has(tabId) ? "dispatch" : "live");
    if (method === "Target.getTargets") {
        if (IS_FIREFOX) {
            const tabs: Browser.tabs.Tab[] = await queryTabs({});
            await verifyControlledTab(sessionId, tabId);
            return { targetInfos: tabs.filter(tab => tab.id !== undefined && session.tabIds.has(tab.id))
                .map(tab => ({ targetId: String(tab.id), type: "page", url: tab.url, title: tab.title })) };
        }
        const targets: Browser.debugger.TargetInfo[] = await chrome.debugger.getTargets();
        const [, checked] = await Promise.all([verifyControlledTab(sessionId, tabId), Promise.all(targets.map(async target => {
            const id = target.tabId;
            if (target.type !== "page" || id === undefined || !session.tabIds.has(id)) return null;
            if (id === tabId) return target;
            try { await verifyControlledTab(sessionId, id); return target; }
            catch { return null; }
        }))]);
        return { targetInfos: checked.filter(target => target?.tabId !== undefined && session.tabIds.has(target.tabId)) };
    }
    if (method === "Page.navigate")
        assertSessionUrl(session, params.commandParams?.url ?? params.command_params?.url ?? "");
    else if ((session.urlPolicy?.allowedOrigins?.length || session.urlPolicy?.blockedOrigins?.length) && !/^(Page.stopLoading|Emulation.clear|Network.setExtraHTTPHeaders|Page.removeScriptToEvaluateOnNewDocument)/.test(method))
        assertSessionUrl(session, (await beforeDeadline(() => getTab(tabId), deadlineAt,
            { tabId, method, phase: "URL policy", executionState: "not_started" })).url ?? "about:blank");
    if (!attachedTabs.has(tabId))
        throw Object.assign(new Error("Debugger unattached"), { code: "DEBUGGER_DETACHED", executionState: "not_started", uncertain: false });
    const dispatch = { deadlineAt, ownerId: sessionId };
    const router = IS_FIREFOX ? firefoxFrameRouting : frameRouting;
    const send = (command: object) => router.command(tabId, method, command, params.frameId, (url: string) => assertSessionUrl(session, url), dispatch);
    const inspect: CdpRequest = async <K extends CdpMethod>(inspectMethod: K, inspectParams: CdpParams<K>) =>
      await router.command(tabId, inspectMethod, inspectParams, params.frameId, (url: string) => assertSessionUrl(session, url), dispatch) as CdpResult<K>;
    if (method === "Page.handleJavaScriptDialog") {
      const result = await sendCdpCommand(tabId, method, params.commandParams ?? params.command_params ?? {}, dispatch, commandHealth.dialog(tabId)?.sessionId);
      commandHealth.event(tabId, "Page.javascriptDialogClosed", {});
      return result;
    }
    if (commandHealth.dialog(tabId)) throw Object.assign(new Error("A native browser dialog is open. Read events and use handleDialog before continuing."), { code: "DIALOG_OPEN", executionState: "not_started", uncertain: false, details: { tabId, method, phase: "preflight", dialogType: commandHealth.dialog(tabId)?.type } });
    // Let the dispatch deadline report whether the debugger received the command.
    return withTabLock(tabId, () => guardedCdp({ method, tabId, consent: uploadConsent, getTab,
        inspectTarget: (uploadMethod: string, command: Record<string, unknown>) => uploadTargetUrl(uploadMethod, command, inspect),
        commandParams: params.commandParams ?? params.command_params ?? {}, send,
      }), deadlineAt, method, 25);
}
async function executeInputGesture(params: CommandParams) {
    const tabId = tabIdFromParams(params);
    const methodTimeoutMs = commandTimeoutMs(params);
    const { sessionId, session } = await ensureControlledTab(params, tabId, true, undefined, "dispatch");
    const cursorId = cursorIdFromParams(params);
    const steps = Array.isArray(params.steps) ? params.steps : [];
    if (!steps.length)
        throw new Error("inputGesture requires at least one step");
    if (steps.length > 5000)
        throw new Error(`inputGesture step limit exceeded: ${steps.length}`);
    for (const [index, step] of steps.entries()) {
        if (step.method.startsWith("Target."))
            throw new Error("Direct target control is unavailable in input gestures");
        if (step.cursor) {
            finiteNumber(step.cursor.x, `steps[${index}].cursor.x`);
            finiteNumber(step.cursor.y, `steps[${index}].cursor.y`);
        }
        const params = step.commandParams ?? step.command_params;
        if (params && (step.method === "Input.dispatchMouseEvent" || step.method === "Input.dispatchTouchEvent")) {
            if (params.x !== undefined)
                finiteNumber(params.x, `steps[${index}].commandParams.x`);
            if (params.y !== undefined)
                finiteNumber(params.y, `steps[${index}].commandParams.y`);
        }
    }
    const deadlineAt = params.deadlineAt ?? Date.now() + methodTimeoutMs;
    await attachTab(tabId, sessionId, deadlineAt);
    let moveSequence = cursorStateByTabId.get(tabId)?.get(cursorId)?.moveSequence ?? 0;
    const pressed = new PressedInput();
    let inputCleanup: { attempted: number; succeeded: boolean } | undefined;
    return withTabLock(tabId, async () => {
        const lifetime = commandHealth.lifetime(tabId);
        const results = [];
        const runBounded = <T>(run: () => T | Promise<T>, end: number, method: string, phase: string) => {
            let task: Promise<T> | undefined;
            const startedAt = Date.now();
            return beforeDeadline(() => {
                task = Promise.resolve().then(run);
                return task;
            }, end, { tabId, method, phase }).catch((error: unknown) => {
                if (task && !lifetime.closed && record(error).code === "TIMEOUT") commandHealth.track(tabId, task, "gesture", method, startedAt);
                throw error;
            });
        };
        const runStep = <T>(run: () => T | Promise<T>, method: string) => runBounded(run, deadlineAt, method, "gesture");
        const hasCursorSteps = steps.some((s) => s.cursor && Number.isFinite(s.cursor.x) && Number.isFinite(s.cursor.y));
        const cursorPublishInterval = hasCursorSteps && steps.length > 20 ? Math.max(1, Math.floor(steps.length / 20)) : 1;
        let stepIndex = 0;
        let pointerDown = false;
        try {
        for (const step of steps) {
            await beforeDeadline(() => {}, deadlineAt, { tabId, method: step.method, phase: "gesture", executionState: results.length ? "unknown" : "not_started" });
            stepIndex += 1;
            const isLast = stepIndex === steps.length;
            const commandParams = step.commandParams ?? step.command_params ?? {};
            const inputMethod = step.method === VERIFIED_MOUSE_PRESS ? "Input.dispatchMouseEvent" : step.method;
            const action = gestureAction(inputMethod === step.method ? step : { ...step, method: inputMethod }, pointerDown);
            if (step.cursor && Number.isFinite(step.cursor.x) && Number.isFinite(step.cursor.y)) {
                moveSequence += 1;
                const point = params.frameId && params.frameId !== "main" ? await runStep(() => framePoint({ ...params, ...step.cursor, deadlineAt }), step.method) : step.cursor;
                const patch = cursorState({
                    cursorId,
                    session,
                    x: point.x,
                    y: point.y,
                    visible: step.cursor.visible !== false,
                    moveSequence,
                    action,
                });
                if (isLast || stepIndex % cursorPublishInterval === 1) {
                    await beforeDeadline(() => verifyControlledTab(sessionId, tabId), deadlineAt,
                        { tabId, method: step.method, phase: "cursor authorization", executionState: "not_started" });
                    await publishCursorState(tabId, patch, deadlineAt);
                } else
                    cursorStatesForTab(tabId).set(cursorId, patch);
            }
            if (inputMethod === "Input.dispatchMouseEvent")
                pointerDown = commandParams.type !== "mouseReleased" && Number(commandParams.buttons) > 0;
            if (typeof step.method === "string" && step.method.length > 0) {
                let expired = false;
                const dispatch = { deadlineAt, ownerId: sessionId, verifyCurrent: () => {
                    if (expired) throw deadlineError({ tabId, method: step.method, phase: "gesture", executionState: "not_started" });
                } };
                const input = step.method.startsWith("Input.");
                let dispatched = false;
                const onDispatch = (routed: Record<string, unknown>, task: Promise<unknown>) => {
                    dispatched = true;
                    if (input) pressed.dispatched(inputMethod, routed, task);
                };
                try {
                  results.push(await runStep(() => guardedCdp({ method: step.method, tabId, consent: uploadConsent, getTab,
                    inspectTarget: (method: string, command: Record<string, unknown>) => uploadTargetUrl(method, command, (nestedMethod: string, nestedCommand: object) => sendCdpCommand(tabId, nestedMethod, nestedCommand, dispatch)),
                    commandParams,
                    send: async (command: object) => {
                        const result = await (IS_FIREFOX ? firefoxFrameRouting : frameRouting).command(tabId, step.method, command, params.frameId,
                          (url: string) => assertSessionUrl(session, url), { ...dispatch, onDispatch });
                        const exception = record(result).exceptionDetails;
                        if (exception) throw pageException(exception);
                        return result;
                    },
                  }), step.method));
                } catch (error) {
                    expired = true;
                    if (input && !dispatched && record(error).code === "TIMEOUT" && error instanceof Error)
                        Object.assign(error, { executionState: "not_started", uncertain: false,
                            details: { ...record(record(error).details), executionState: "not_started" } });
                    throw error;
                }
            }
            const delayMs = Number(step.delayMs ?? step.delay_ms ?? 0);
            if (delayMs > 0)
                await beforeDeadline(() => sleep(Math.min(delayMs, 1000)), deadlineAt,
                    { tabId, method: step.method, phase: "gesture delay" });
        }
        } catch (error) {
            const cleanupDeadline = Date.now() + GESTURE_CLEANUP_TIMEOUT_MS;
            // Reserve part of the cleanup budget for release commands if a press stalls.
            const pressesSettled = await beforeDeadline(() => pressed.waitForPresses(), cleanupDeadline - GESTURE_CLEANUP_TIMEOUT_MS / 2,
                { tabId, phase: "pending gesture presses" }).then(() => true, () => false);
            const releases = pressed.releases();
            if (!releases.length && pressesSettled) throw partialDispatchError(error, results.length);
            // Give every release a chance even if another release fails or hangs.
            const settled = await Promise.allSettled(releases.map(({ method, command }) => {
                if (record(error).code === "CLICK_UNVERIFIED" && method === "Input.dispatchMouseEvent") command = { ...command, x: -1, y: -1 };
                // Release on the tab even if the original frame has gone away.
                return runBounded(() => sendCdpCommand(tabId, method, command, { deadlineAt: cleanupDeadline, ownerId: sessionId }),
                    cleanupDeadline, method, "gesture cleanup");
            }));
            inputCleanup = {
                attempted: releases.length, succeeded: pressesSettled && settled.every(result => result.status === "fulfilled"),
            };
            throw partialDispatchError(error, results.length, { inputCleanup });
        }
        return { results, cursorId, moveSequence };
    }, deadlineAt, "inputGesture", GESTURE_CLEANUP_TIMEOUT_MS + 50).catch((error: unknown) => {
        const details = record(record(error).details);
        if (error instanceof Error && record(error).code === "TIMEOUT" && !details.inputCleanup && (inputCleanup || pressed.releases().length))
            Object.assign(error, { details: { ...details, inputCleanup: inputCleanup ?? "pending" } });
        throw error;
    });
}
  return { executeCdp, executeInputGesture };
}
