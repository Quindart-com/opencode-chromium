import { z } from "zod/mini";
import { beforeDeadline } from "../../../src/shared/deadline.ts";
import type { CommandParams } from "./command-schema.ts";
import type { CursorState } from "./cursor-state.ts";
import { CURSOR_SCRIPTS,cursorIdFromParams,cursorState } from "./cursor-state.ts";
import type { BackgroundRuntimeDependencies as Dependencies } from "./types.ts";

export const CURSOR_CLEANUP_TIMEOUT_MS = 500;

export function createCursorRuntime(dependencies: Dependencies) {
  const { chrome, cursorInjectedTabs, cursorArrivalWaiters, cursorStatesForTab, tabIdFromParams, ensureControlledTab, IS_FIREFOX, firefoxFrameRouting, frameRouting, assertSessionUrl, cursorStateByTabId, finiteNumber } = dependencies;
async function injectCursor(tabId: number, deadlineAt: number, isCurrent: () => boolean) {
    if (!chrome.scripting?.executeScript || !isCurrent()) return false;
    if (cursorInjectedTabs.has(tabId)) return true;
    try {
        await beforeDeadline(() => chrome.scripting.executeScript({ target: { tabId }, files: CURSOR_SCRIPTS, injectImmediately: true }),
            deadlineAt, { tabId, method: "cursor", phase: "injection" });
        if (!isCurrent()) return false;
        cursorInjectedTabs.add(tabId);
        return true;
    }
    catch (error) {
        if ((error as { code?: string })?.code === "TIMEOUT") throw error;
        return false;
    }
}
function cursorWaiterKey(tabId: number, cursorId: string, moveSequence: number) {
    return `${tabId}:${cursorId}:${moveSequence}`;
}
async function waitForCursorArrival(tabId: number, cursorId: string, moveSequence: number, timeoutMs: number) {
    const key = cursorWaiterKey(tabId, cursorId, moveSequence);
    return new Promise<{
        arrived: boolean;
        timedOut: boolean;
    }>((resolve) => {
        const timer = setTimeout(() => {
            cursorArrivalWaiters.delete(key);
            resolve({ arrived: false, timedOut: true });
        }, timeoutMs);
        cursorArrivalWaiters.set(key, () => {
            clearTimeout(timer);
            cursorArrivalWaiters.delete(key);
            resolve({ arrived: true, timedOut: false });
        });
    });
}
async function deliverCursorState(tabId: number, state: CursorState, deadlineAt: number) {
    const { cursorId } = state;
    const isCurrent = () => cursorStateByTabId.get(tabId)?.get(cursorId) === state;
    const send = async () => {
        if (!(await injectCursor(tabId, deadlineAt, isCurrent)) || !isCurrent())
            throw new Error(`Could not inject cursor overlay into tab ${tabId}`);
        return beforeDeadline(() => {
            if (!isCurrent()) throw new Error(`Cursor state changed for tab ${tabId}`);
            return chrome.tabs.sendMessage(tabId, { type: "OPENCODE_CURSOR_STATE", ...state });
        }, deadlineAt, { tabId, method: "cursor", phase: "delivery" });
    };
    try {
        const response = await send();
        return { delivered: true, retried: false, response };
    }
    catch (error) {
        if (!isCurrent() || (error as { code?: string })?.code === "TIMEOUT") throw error;
        cursorInjectedTabs.delete(tabId);
    }
    const response = await send();
    return { delivered: true, retried: true, response };
}
function publishCursorState(tabId: number, state: CursorState, deadlineAt = Date.now() + 2000) {
    const pending = { ...state, cursorId: state.cursorId ?? "default" };
    cursorStatesForTab(tabId).set(pending.cursorId, pending);
    return deliverCursorState(tabId, pending, deadlineAt);
}
async function framePoint(params: CommandParams) {
    const tabId = tabIdFromParams(params);
    const { session } = await ensureControlledTab(params, tabId);
    const point = { x: params.x ?? 0, y: params.y ?? 0 };
    if (!params.frameId || params.frameId === "main") return point;
    const deadlineAt = Math.min(params.deadlineAt ?? Infinity, Date.now() + 5000);
    if (IS_FIREFOX) return z.object({ x: z.number(), y: z.number() }).parse(await firefoxFrameRouting.command(tabId, "OpenCode.framePoint", point, params.frameId, (url: string) => assertSessionUrl(session, url), { deadlineAt }));
    return frameRouting.viewportPoint(tabId, params.frameId, point, (url: string) => assertSessionUrl(session, url), deadlineAt);
}
async function moveMouse(params: CommandParams) {
    if (params.frameId) params = { ...params, ...await framePoint(params) };
    const tabId = tabIdFromParams(params);
    const { session } = await ensureControlledTab(params, tabId);
    const cursorId = cursorIdFromParams(params);
    const previous = cursorStateByTabId.get(tabId)?.get(cursorId);
    const moveSequence = params.moveSequence !== undefined && Number.isInteger(params.moveSequence)
        ? params.moveSequence
        : (previous?.moveSequence ?? 0) + 1;
    const state = cursorState({
        cursorId,
        session,
        x: finiteNumber(params.x, "x"),
        y: finiteNumber(params.y, "y"),
        visible: params.visible !== false,
        moveSequence,
        action: typeof params.action === "string" ? params.action : null,
    });
    const arrival = params.waitForArrival
        ? waitForCursorArrival(tabId, cursorId, moveSequence, params.timeoutMs ?? 2000)
        : null;
    const delivery = await publishCursorState(tabId, state);
    if (arrival) {
        const result = await arrival;
        if (result.timedOut)
            throw new Error(`Cursor did not report arrival within ${params.timeoutMs ?? 2000}ms`);
        return { ...result, ...delivery };
    }
    return { moveSequence, cursorId, ...delivery };
}
async function hideCursor(tabId: number, cursorId?: string) {
    const states = cursorStateByTabId.get(tabId);
    if (!states?.size && !cursorInjectedTabs.has(tabId)) return;
    const ids = cursorId ? [cursorId] : [...(states?.keys() ?? ["default"])];
    const deadlineAt = Date.now() + CURSOR_CLEANUP_TIMEOUT_MS;
    const hidden = ids.map(id => {
        const previous = states?.get(id) ?? { x: -100, y: -100, moveSequence: 0, cursorId: id, label: id, visible: false };
        return { ...previous, cursorId: id, visible: false, moveSequence: previous.moveSequence + 1 };
    });
    for (const state of hidden) cursorStatesForTab(tabId).set(state.cursorId, state);
    for (const state of hidden) await deliverCursorState(tabId, state, deadlineAt);
}
  return { injectCursor, cursorWaiterKey, waitForCursorArrival, publishCursorState, framePoint, moveMouse, hideCursor };
}
