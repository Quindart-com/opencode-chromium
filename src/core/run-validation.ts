import { record } from "../shared/values.ts";
import { BrowserRuntimeError,type ValidationReason } from "./errors.ts";
import type { Step } from "./registry.ts";

const RISK_WORDS = /\b(delete|remove|send|submit|publish|post|buy|purchase|pay|checkout|confirm|approve|permission|save|sign[ -]?in|log[ -]?in)\b/i;
export const siteWriteStep = (step: Step) => step.action === "capability" && step.capability === "site.call" &&
  record(step.input).changes !== undefined && record(step.input).dryRun !== true;

export function requiresApproval(steps: Step[] = []) {
  const reasons = [];
  const named = new Map(steps.filter((step) => step.id).map((step) => [step.id, step]));
  for (const step of steps) {
    if (siteWriteStep(step)) reasons.push("website mutation batch");
    const referenced = step.target?.fromStep ? named.get(step.target.fromStep) : null;
    const targetText = JSON.stringify([step.target ?? {}, referenced?.target ?? {}, referenced?.value]);
    if (["upload", "clipboardRead", "clipboardWrite", "close"].includes(step.action)) reasons.push(step.action);
    if (step.action === "handleDialog" && step.value === "accept") reasons.push("dialog accept");
    if (step.action === "press" && /^(enter|return)$/i.test(step.key ?? "")) reasons.push("submit-capable key press");
    if (["click", "doubleClick"].includes(step.action) && RISK_WORDS.test(targetText)) reasons.push("consequential click target");
    if (["fill", "replaceText", "fillForm", "type"].includes(step.action) && /password|passcode|otp|credit.?card|cvv/i.test(`${targetText} ${JSON.stringify(step.fields ?? {})}`)) {
      reasons.push("sensitive form input");
    }
    if (step.action === "capability" && /clipboard\.write|uploads\.|forms\.|advanced\.(drag|locator)/i.test(step.capability ?? "")) reasons.push(`capability ${step.capability}`);
    const includeBody = record(step.input).includeBody;
    if (step.action === "capability" && step.capability === "network.inspect" && typeof includeBody === "string" && ["request", "response", "both"].includes(includeBody)) {
      reasons.push("network body inspection");
    }
  }
  return [...new Set(reasons)];
}

export function validateSteps(steps: Step[] | undefined): asserts steps is Step[] {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new BrowserRuntimeError("steps must be a non-empty array of browser actions. To resume an approved run, pass approvalToken by itself.", {
      code: "INVALID_REQUEST", details: { validationReason: "required_field" },
    });
  }
  if (steps.length !== 1 && steps.some(siteWriteStep)) throw new Error("Submit all website changes in one site.call changes list.");
  const ids = new Set();
  for (const [index, step] of steps.entries()) {
    const invalid = (field: string, expected: string, validationReason: ValidationReason) =>
      new BrowserRuntimeError(`steps[${index}].${field} requires ${expected}.`, {
        code: "INVALID_REQUEST", details: { validationReason },
      });
    const required = (field: keyof Step, expected: string) => {
      if (step[field] === undefined) throw invalid(field, expected, "required_field");
    };
    if (step.id && ids.has(step.id)) throw invalid("id", "a unique step ID", "duplicate_id");
    if (step.target?.fromStep && !ids.has(step.target.fromStep)) {
      throw invalid("target.fromStep", "the ID of an earlier named step", "invalid_reference");
    }
    if (step.id) ids.add(step.id);
    if (step.action === "navigate") required("url", "an HTTP(S) URL or about:blank");
    if (step.action === "navigate" && !(/^https?:\/\//i.test(step.url ?? "") || step.url === "about:blank")) {
      throw invalid("url", "an HTTP(S) URL or about:blank", "invalid_format");
    }
    if (["fill", "replaceText", "select", "type", "clipboardWrite"].includes(step.action)) required("value", "a string");
    if (step.action === "fillForm") required("fields", "an object mapping CSS selectors to strings");
    if (step.action === "press") required("key", "a key or chord string such as Enter or Control+A");
    if (step.action === "drag") required("path", "an array of {x, y} coordinate pairs");
    if (step.action === "upload") required("files", "an array of file path strings");
    if (step.action === "capability") required("capability", "a capability name string");
    if (step.action === "handleDialog") {
      const expected = 'the string "accept" or "dismiss"';
      required("value", expected);
      if (!["accept", "dismiss"].includes(step.value ?? "")) throw invalid("value", expected, "invalid_value");
    }
    if (["click", "doubleClick", "hover", "focus", "fill", "replaceText", "select", "upload", "assert"].includes(step.action) && !step.target) {
      throw invalid("target", "a target object", "required_field");
    }
  }
}
