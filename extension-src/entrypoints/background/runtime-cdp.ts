import type { Browser,WxtBrowser } from "wxt/browser";
import type { CdpMethod,CdpParams,CdpRequest,CdpResult } from "../../../src/shared/cdp.ts";
import { beforeDeadline,deadlineError } from "../../../src/shared/deadline.ts";
import { pageException } from "../../../src/shared/page-error.ts";
import { record } from "../../../src/shared/values.ts";
import type { CommandHealth } from "./command-health.ts";
import type { CommandParams } from "./command-schema.ts";
import { cursorState } from "./cursor-state.ts";
import type { CdpDispatch } from "./frame-routing.ts";
import { GESTURE_CLEANUP_TIMEOUT_MS, PressedInput } from "./gesture-cleanup.ts";
import type { BackgroundRuntimeDependencies as Dependencies, TabOwner } from "./types.ts";

export function dispatchCdpCommand(
  chrome: WxtBrowser, commandHealth: CommandHealth, tabId: number, method: string, commandParams: object,
  { deadlineAt, onDispatch }: CdpDispatch, sessionId?: string, sendFirefoxCommand?: (timeoutMs: number) => Promise<unknown>,
) {
  const params = record(commandParams);
  const timeoutMs = deadlineAt - Date.now();
  if (timeoutMs <= 0) throw deadlineError({ tabId, method, phase: "authorization", executionState: "not_started" });
  const task = sendFirefoxCommand ? sendFirefoxCommand(timeoutMs) : new Promise<unknown>((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId, ...(sessionId ? { sessionId } : {}) }, method, params, result => {
      const error = chrome.runtime.lastError;
      if (error)
        reject(Object.assign(new Error(error.message), /could not find (object|node)|no node with given id|cannot find context|no frame for given id|cannot find frame/i.test(error.message ?? "") ? { code: "STALE_TARGET", uncertain: false, executionState: "not_started" } : {}));
      else resolve(result ?? {});
    });
  });
  onDispatch?.(params, task);
  return beforeDeadline(() => task, deadlineAt, { tabId, phase: "command", method, executionState: "unknown", dialogType: commandHealth.dialog(tabId)?.type }).catch(error => {
    if (record(error).code === "TIMEOUT") commandHealth.track(tabId, task);
    throw error;
  });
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
    return withTabLock(tabId, async () => {
        const results = [];
        const pressed = new PressedInput();
        const runBounded = <T>(run: () => T | Promise<T>, end: number, method: string, phase: string) => {
            let task: Promise<T> | undefined;
            return beforeDeadline(() => {
                task = Promise.resolve().then(run);
                return task;
            }, end, { tabId, method, phase }).catch((error: unknown) => {
                if (task && record(error).code === "TIMEOUT") commandHealth.track(tabId, task);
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
            const action = gestureAction(step, pointerDown);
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
                if (isLast || stepIndex % cursorPublishInterval === 1)
                    await runStep(async () => {
                        await verifyControlledTab(sessionId, tabId);
                        if (deadlineAt <= Date.now()) throw deadlineError({ tabId, method: step.method, phase: "cursor", executionState: "not_started" });
                        return publishCursorState(tabId, patch);
                    }, step.method);
                else
                    cursorStatesForTab(tabId).set(cursorId, patch);
            }
            if (step.method === "Input.dispatchMouseEvent")
                pointerDown = commandParams.type !== "mouseReleased" && Number(commandParams.buttons) > 0;
            if (typeof step.method === "string" && step.method.length > 0) {
                const dispatch = { deadlineAt, ownerId: sessionId };
                const input = step.method.startsWith("Input.");
                let dispatched = false;
                const onDispatch = (routed: Record<string, unknown>, task: Promise<unknown>) => {
                    dispatched = true;
                    if (input) pressed.dispatched(step.method, routed, task);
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
                    if (input && !dispatched && record(error).code === "TIMEOUT" && error instanceof Error)
                        Object.assign(error, { executionState: "not_started", uncertain: false,
                            details: { ...record(record(error).details), executionState: "not_started" } });
                    throw error;
                }
            }
            const delayMs = Number(step.delayMs ?? step.delay_ms ?? 0);
            if (delayMs > 0)
                await runStep(() => sleep(Math.min(delayMs, 1000)), step.method);
        }
        } catch (error) {
            const cleanupDeadline = Date.now() + GESTURE_CLEANUP_TIMEOUT_MS;
            // Reserve part of the cleanup budget for release commands if a press stalls.
            const pressesSettled = await beforeDeadline(() => pressed.waitForPresses(), cleanupDeadline - GESTURE_CLEANUP_TIMEOUT_MS / 2,
                { tabId, phase: "pending gesture presses" }).then(() => true, () => false);
            const releases = pressed.releases();
            if (!releases.length && pressesSettled) throw partialDispatchError(error, results.length);
            // Give every release a chance even if another release fails or hangs.
            const settled = await Promise.allSettled(releases.map(({ method, command }) =>
                // Release on the tab even if the original frame has gone away.
                runBounded(() => sendCdpCommand(tabId, method, command, { deadlineAt: cleanupDeadline, ownerId: sessionId }),
                    cleanupDeadline, method, "gesture cleanup")));
            throw partialDispatchError(error, results.length, { inputCleanup: {
                attempted: releases.length, succeeded: pressesSettled && settled.every(result => result.status === "fulfilled"),
            } });
        }
        return { results, cursorId, moveSequence };
    }, deadlineAt, "inputGesture", GESTURE_CLEANUP_TIMEOUT_MS + 50);
}
  return { executeCdp, executeInputGesture };
}
