import { createHash } from "node:crypto";
import { nodeFrameId } from "../browser/operations/page-state.ts";
import { record } from "../shared/values.ts";
import { stopsBrowserChain } from "./failure-context.ts";
import { BrowserRuntimeError } from "./errors.ts";
import type { Step } from "./registry.ts";
import type { RuntimePort,RuntimeSession } from "./runtime-types.ts";

const automatic = new Set(["navigate", "reload", "back", "forward", "click", "doubleClick"]);
const DOM_QUIET_MS = 500;
// The automatic wait after an action only needs the page's immediate reaction. An explicitly
// requested quiet window keeps the longer interval.
const IMPLICIT_QUIET_MS = 250;
const IMPLICIT_CHANGING_LIMIT_MS = 1000;
export async function settleBrowserStep(runtime: RuntimePort, step: Step, tabId: number, prior: Map<string, unknown>, session: RuntimeSession) {
  const spec = step.settle ?? (automatic.has(step.action) ? { condition: "dom-quiet" as const } : null);
  if (!spec) return null;
  const timeoutMs = Math.max(100, Math.min(spec.timeoutMs ?? 2500, 15000));
  const target = await runtime.resolveTarget({ target: spec.target ?? step.target }, tabId, prior, session.sessionId,
    spec.condition === "dom-quiet" ? "frame" : "element");
  const started = Date.now(), deadlineAt = started + timeoutMs;
  const quietMs = step.settle ? DOM_QUIET_MS : IMPLICIT_QUIET_MS;
  return runtime.operationScope.run({ frameId: target.frameId ?? nodeFrameId(target.nodeId), deadlineAt }, async () => {
    let signature = "", changedAt = started, cheap = true, observedChanges = 0;
    let lastObservedState: "present" | "absent" | "text_mismatch" | "unknown" = "unknown";
    do {
      let passed: boolean;
      let pollAfterMs = 100;
      if (spec.condition === "dom-quiet") {
        // The page already tracks the age of its last relevant DOM mutation, so one tiny probe replaces a
        // full snapshot per poll. Hosts without the probe fall back to the snapshot comparison.
        const quiet = cheap ? record(await runtime.invoke("browser_dom_quiet", { tabId }, session.sessionId).catch(error => { if (stopsBrowserChain(error)) throw error; return null; })) : null;
        const age = quiet?.lastMutationAgeMs;
        if (quiet && typeof age === "number" && Number.isFinite(age) && age >= 0) {
          const now = Date.now();
          const current = `${String(quiet.documentId)}:${String(quiet.revision)}`;
          // The probe already observed mutations between calls. Use its age to
          // avoid polling before a quiet window could finish.
          if (current !== signature) {
            if (signature) observedChanges++;
            signature = current;
            changedAt = Math.max(started, now - age);
          }
          // Live tickers can change indefinitely. End the implicit wait with an explicit
          // unsettled result. An explicitly requested quiet window keeps its full budget.
          const liveCheckMs = !step.settle && observedChanges >= 2 && age < quietMs
            ? IMPLICIT_CHANGING_LIMIT_MS - (now - started) : Infinity;
          if (liveCheckMs <= 0)
            return { condition: spec.condition, settled: false, reason: "page_still_changing" };
          const remaining = quietMs - Math.min(now - changedAt, age);
          passed = remaining <= 0;
          pollAfterMs = Math.max(1, Math.ceil(Math.min(remaining, liveCheckMs)));
        } else {
          cheap = false;
          const snapshot = record(await runtime.invoke("browser_dom_snapshot", { tabId }, session.sessionId));
          const { observation, nodes, ...content } = snapshot;
          const current = createHash("sha256").update(JSON.stringify({ ...content, nodes: Array.isArray(nodes) ? nodes.map(value => { const { node_id: _id, ...node } = record(value); return node; }) : nodes })).digest("hex");
          if (current !== signature) { signature = current; changedAt = Date.now(); }
          const state = record(observation);
          passed = Date.now() - changedAt >= quietMs && (typeof state.lastMutationAgeMs !== "number" || state.lastMutationAgeMs >= quietMs);
        }
      } else {
        try {
          if (spec.condition === "exists" || spec.condition === "not-exists") {
            if (target.selector) {
              const value = await runtime.invoke("browser_locator_count", { tabId, selector: target.selector }, session.sessionId);
              lastObservedState = value.count > 0 ? "present" : "absent";
            } else if (target.nodeId) {
              try {
                await runtime.invoke("browser_page_inspect", { tabId, nodeId: target.nodeId }, session.sessionId);
                lastObservedState = "present";
              } catch (error) {
                const code = record(error).code;
                if (code !== "STALE_TARGET" && code !== "NODE_NOT_FOUND" &&
                  (code !== undefined || !/STALE_TARGET|detached|not found|Unknown DOM node/i.test(String(error)))) throw error;
                lastObservedState = "absent";
              }
            } else throw new Error(`settle condition "${spec.condition}" requires a target selector or nodeId`);
            passed = lastObservedState === (spec.condition === "exists" ? "present" : "absent");
          } else {
            if (!target.selector) throw new Error('settle condition "contains" requires a target selector');
            try {
              const value = await runtime.invoke("browser_locator_text", { tabId, selector: target.selector }, session.sessionId);
              passed = value.text.includes(spec.value ?? "");
              lastObservedState = "text_mismatch";
            } catch (error) {
              if (record(error).code !== "TARGET_NOT_FOUND") throw error;
              lastObservedState = "absent";
              passed = false;
            }
          }
        } catch (error) {
          if (record(error).code === "TIMEOUT" && Date.now() >= deadlineAt) break;
          throw error;
        }
      }
      if (passed) return { condition: spec.condition, settled: true };
      await new Promise(resolve => setTimeout(resolve, Math.min(pollAfterMs, Math.max(0, deadlineAt - Date.now()))));
    } while (Date.now() < deadlineAt);
    if (spec.condition === "dom-quiet") return { condition: spec.condition, settled: false, timedOut: true };
    throw new BrowserRuntimeError(`Settle condition "${spec.condition}" timed out.`, {
      code: "SETTLE_TIMEOUT", details: { condition: spec.condition, lastObservedState },
    });
  });
}
