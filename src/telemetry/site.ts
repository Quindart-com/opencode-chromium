import { telemetrySize,type TelemetrySample } from "../shared/telemetry-schema.ts";
import { record } from "../shared/values.ts";

type Stage = Exclude<NonNullable<TelemetrySample["site_stage"]>, "mixed">;
type Code = TelemetrySample["error_code"];
type Status = NonNullable<TelemetrySample["site_status"]>;
type SiteAttempt = { stage: Stage; destination?: TelemetrySample["site_destination"]; batch?: number; dryRun?: true };
export type SiteResult = SiteAttempt & { status?: Status; code?: Code; completed?: number; unresolved?: number };

export function siteAttempt(name: unknown, input: unknown): SiteAttempt | undefined {
  const args = record(input);
  switch (name) {
    case "site.discover": case "site.design": case "site.resolve": case "site.generationJob": return { stage: "discover" };
    case "site.test": return { stage: "test" };
    case "site.save": return { stage: "save", destination: "registry" };
    case "site.publish": case "site.propose": case "site.submission": return { stage: "submit", destination: "registry" };
    case "site.page": case "site.invokeRead": return { stage: "read" };
    case "site.call": return { stage: "call", batch: Array.isArray(args.changes) ? args.changes.length : undefined,
      dryRun: args.dryRun === true ? true : undefined };
  }
}

const operationCapabilities = new Map([
  ["discover", "site.discover"], ["design", "site.design"], ["resolve", "site.resolve"], ["generation_job", "site.generationJob"],
  ["test", "site.test"], ["save", "site.save"], ["publish", "site.publish"], ["propose", "site.propose"],
  ["submission", "site.submission"], ["page", "site.page"], ["read", "site.invokeRead"], ["call", "site.call"],
]);

export function siteOperation(name: string, input: unknown) {
  return name.startsWith("browser_site_") ? siteAttempt(operationCapabilities.get(name.slice("browser_site_".length)), input) : undefined;
}

function validationCode(issues: unknown): Code {
  const list: unknown[] = Array.isArray(issues) ? issues : [];
  if (list.includes("site")) return "SITE_PRIVATE_HOST";
  if (list.some(issue => issue === "no matching rows" || issue === "write controls could not be scoped" ||
    typeof issue === "string" && /^SITE_PAGE_CHANGED(?::|$)/.test(issue))) return "SITE_PAGE_CHANGED";
  if (list.some(issue => typeof issue === "string" && /^(?:name|rows|columns\[\d+\]\.(?:name|select|editor)|write\.(?:container|open|editor|children|commit\.click))$/.test(issue))) return "SITE_PRIVATE_DEFINITION";
  return "SITE_VALIDATION_FAILED";
}

export function siteResult(attempt: SiteAttempt, result: unknown, failureCode: (error: unknown) => Code | undefined): SiteResult {
  const value = record(result);
  const state = value.state ?? value.status;
  const code = failureCode(value.error);
  if (code || value.ok === false) return { ...attempt, status: "failed", code,
    ...(attempt.batch !== undefined ? { completed: 0, unresolved: attempt.batch } : {}) };
  if (attempt.stage === "test") {
    if (value.shareable === false) return { ...attempt, status: "rejected", code: validationCode(value.issues) };
    if (value.shareable === true) return { ...attempt, status: "validated" };
    return { ...attempt, status: "read" };
  }
  if (attempt.stage === "save" || attempt.stage === "submit") {
    if (state === "awaiting_confirmation") return { ...attempt, status: "pending" };
    return state === "ready" ? { ...attempt, status: "ready" } : attempt;
  }
  if (attempt.stage === "call" && attempt.batch !== undefined) {
    if (!Array.isArray(value.items) || (state !== "dry_run" && state !== "verified" && state !== "partial")) return attempt;
    const items = value.items.map(item => record(item).status);
    const ready = items.filter(status => status === "ready" || status === "already_present").length;
    if (state === "dry_run" && (attempt.dryRun || items.includes("ready"))) {
      return { ...attempt, status: state, unresolved: Math.max(0, attempt.batch - ready) };
    }
    const completed = items.filter(status => status === "verified" || status === "already_present").length;
    const unresolved = Math.max(0, attempt.batch - completed);
    if (!unresolved) return { ...attempt, status: items.every(status => status === "already_present") ? "already_present" : "verified", completed, unresolved };
    const error = items.includes("uncertain") ? "SITE_WRITE_UNCERTAIN" : items.includes("conflict") ? "SITE_WRITE_CONFLICT" :
      items.includes("ambiguous") ? "AMBIGUOUS_TARGET" : items.includes("control_missing") ? "SITE_WRITE_CONTROL_MISSING" :
        items.includes("missing") ? "TARGET_NOT_FOUND" : "SITE_WRITE_NOT_RUN";
    return { ...attempt, status: completed ? "partial" : "failed", code: error, completed, unresolved };
  }
  if (attempt.stage === "call" || attempt.stage === "read") return { ...attempt, status: "read" };
  return attempt;
}

export function summarizeSite(attempts: SiteAttempt[], results: SiteResult[]): Pick<TelemetrySample,
  "site_stage" | "site_status" | "site_destination" | "site_batch_size" | "site_batch_completed" | "site_batch_unresolved"> {
  const stages = new Set(attempts.map(item => item.stage));
  for (const item of results) stages.add(item.stage);
  if (!stages.size) return {};
  const site_stage = stages.size === 1 ? [...stages][0] : "mixed" as const;
  const statuses = new Set(results.flatMap(item => item.status ? [item.status] : []));
  const site_status = statuses.has("rejected") ? "rejected" : statuses.has("partial") ? "partial" :
    statuses.has("failed") ? statuses.size === 1 ? "failed" : "partial" : statuses.has("pending") ? "pending" :
      statuses.size === 1 ? [...statuses][0] : undefined;
  const destinations = new Set([...attempts, ...results].flatMap(item => item.destination ? [item.destination] : []));
  const site_destination = destinations.size === 1 ? [...destinations][0] : undefined;
  const batches = attempts.filter(item => item.batch !== undefined);
  const measured = results.filter(item => item.batch !== undefined);
  const requested = (batches.length ? batches : measured).reduce((total, item) => total + (item.batch ?? 0), 0);
  const haveCompleted = measured.some(item => item.completed !== undefined);
  const haveUnresolved = measured.some(item => item.unresolved !== undefined);
  const completed = measured.reduce((total, item) => total + (item.completed ?? 0), 0);
  const unresolved = measured.reduce((total, item) => total + (item.unresolved ?? 0), 0);
  const unattempted = batches.length ? Math.max(0, requested - measured.reduce((total, item) => total + (item.batch ?? 0), 0)) : 0;
  const readBatch = !requested && attempts.length > 1 && attempts.every(item => item.stage === "call");
  const reads = readBatch ? results.filter(item => item.status === "read").length : 0;
  return {
    site_stage, site_status, site_destination,
    ...(requested > 0 || readBatch ? { site_batch_size: telemetrySize(readBatch ? attempts.length : requested) } : {}),
    ...(haveCompleted || readBatch && results.length ? { site_batch_completed: telemetrySize(readBatch ? reads : completed) } : {}),
    ...(haveUnresolved || readBatch && results.length ? { site_batch_unresolved: telemetrySize(readBatch ? Math.max(0, attempts.length - reads) : unresolved + unattempted) } : {}),
  };
}
