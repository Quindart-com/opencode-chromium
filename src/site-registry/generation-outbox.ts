import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { withRuntimeLock } from "../control/state.ts";
import { catalogGenerationInput, catalogGenerationResult } from "./catalog.ts";
import { registryRequest, siteGenerationDirectory, siteGrant } from "./client.ts";

type Proposal = z.infer<typeof catalogGenerationInput>;
type Receipt = z.infer<typeof catalogGenerationResult>;
type Target = { profile: string; grant: string; url: URL };
const entrySchema = z.strictObject({
  grantHash: z.string(),
  createdAt: z.number(),
  proposal: catalogGenerationInput,
  result: catalogGenerationResult.nullable(),
});
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const retentionMs = 14 * 86400000;

export function generationOutbox(request = registryRequest) {
  const inFlight = new Map<string, Promise<Receipt | { receipt: string; outcome: "queued"; revision: null }>>();

  function file(target: Target) {
    return path.join(siteGenerationDirectory(target.profile), hash(target.url.hostname) + ".json");
  }
  function load(target: Target) {
    let data: unknown;
    try { data = JSON.parse(fs.readFileSync(file(target), "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const item = entrySchema.parse(data);
    return item.grantHash === hash(target.grant) && item.createdAt + retentionMs > Date.now() ? item : null;
  }
  function store(target: Target, entry: z.infer<typeof entrySchema>) {
    const filename = file(target), temp = filename + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temp, JSON.stringify(entry), { mode: 0o600, flag: "wx", flush: true });
      fs.renameSync(temp, filename);
    } finally { fs.rmSync(temp, { force: true }); }
  }

  async function send(target: Target, item: NonNullable<ReturnType<typeof load>>, signal?: AbortSignal) {
    const receipt = item.proposal.receipt;
    if (item.result && item.result.outcome !== "pending") return item.result;
    const key = JSON.stringify([target.profile, target.grant, receipt]);
    const existing = inFlight.get(key);
    if (existing) return existing;
    const attempt = (async () => {
      let result: Receipt;
      try {
        const reply = await request(target.profile, "catalog-propose", item.proposal, signal, target.grant);
        result = catalogGenerationResult.parse(reply);
        if (result.receipt !== receipt) throw Error("SITE_RECEIPT_MISMATCH");
      } catch (error) {
        if (siteGrant(target.profile) !== target.grant) throw Error("SITE_REGISTRY_DISABLED", { cause: error });
        const status = error instanceof Error ? Number(Reflect.get(error, "status")) : NaN;
        // Preserve the exact signed payload across uncertain transport failures.
        if (!(status >= 400 && status < 500 && status !== 429))
          return { receipt, outcome: "queued" as const, revision: null };
        result = { receipt, outcome: "unavailable", revision: null };
      }
      if (siteGrant(target.profile) !== target.grant) throw Error("SITE_REGISTRY_DISABLED");
      await withRuntimeLock(siteGenerationDirectory(target.profile), () => {
        const latest = load(target);
        if (latest?.proposal.receipt === receipt && siteGrant(target.profile) === target.grant &&
            (!latest.result || latest.result.outcome === "pending")) store(target, { ...latest, result });
      }, "outbox.lock");
      return result;
    })();
    inFlight.set(key, attempt);
    try { return await attempt; }
    finally { inFlight.delete(key); }
  }

  return {
    async submit(target: Target, proposal: Proposal) {
      const item = await withRuntimeLock(siteGenerationDirectory(target.profile), () => {
        if (siteGrant(target.profile) !== target.grant) throw Error("SITE_REGISTRY_DISABLED");
        const latest = load(target);
        if (latest?.proposal.receipt === proposal.receipt && JSON.stringify(latest.proposal) !== JSON.stringify(proposal))
          throw Error("SITE_RECEIPT_MISMATCH");
        if (latest && (latest.proposal.receipt === proposal.receipt || !latest.result || latest.result.outcome === "pending")) return latest;
        const next = { grantHash: hash(target.grant), createdAt: Date.now(), proposal, result: null };
        store(target, next);
        return next;
      }, "outbox.lock");
      return send(target, item, AbortSignal.timeout(3500));
    },
    async resume(target: Target, signal?: AbortSignal) {
      const item = load(target);
      return item ? send(target, item, signal ?? AbortSignal.timeout(3500)) : null;
    },
  };
}
