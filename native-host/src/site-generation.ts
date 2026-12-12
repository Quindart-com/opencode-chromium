import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { z } from "zod";
import type { SiteGenerationCandidates, SiteGenerationResult, SiteGenerationState } from "../../src/shared/rpc.ts";
import { catalogSite } from "../../src/site-registry/catalog.ts";
import { configuredRegistryOrigin, signedRegistryRequest } from "../../src/site-registry/client.ts";
import { publisherDemandIndex } from "../../src/site-registry/demand-policy.ts";
import type { Database } from "./memory/database.ts";

const inputSchema = z.strictObject({ site: catalogSite, scope: z.string().regex(/^[a-f0-9]{64}$/), receipt: z.string().uuid().optional() });
const resultSchema = z.strictObject({ state: z.enum(["requested", "ready", "unavailable"] satisfies SiteGenerationState[]) });
const hostnameRow = z.object({ hostname: catalogSite });
const pendingRow = z.object({ site: catalogSite, receipt: z.string().uuid() });
const throttled = z.object({ code: z.literal("SITE_PROVIDER_THROTTLED"), retryAt: z.number().int().positive() });

export function createSiteGeneration(db: Database, activeProfile: () => string | null, patternGrant: (profile: string) => string | null | undefined, {
  origin = configuredRegistryOrigin, index = publisherDemandIndex, send = signedRegistryRequest,
} = {}) {
  function localSites(profile: string) {
    const rows = db.prepare(`SELECT a.hostname FROM (
      SELECT e.action_id FROM memory_event_profiles p JOIN memory_usage_events e ON e.id=p.item_id
      WHERE p.profile_id=? AND e.event_type='action_recorded' AND e.success=1
      ORDER BY p.item_id DESC LIMIT 2000
    ) recent JOIN memory_actions_v2 a ON a.id=recent.action_id
      WHERE a.hostname IS NOT NULL GROUP BY a.hostname ORDER BY COUNT(*) DESC, a.hostname`).all(profile);
    return rows.flatMap(row => {
      const parsed = hostnameRow.safeParse(row);
      return parsed.success ? [parsed.data.hostname] : [];
    });
  }
  const scopeFor = (profile: string, destination: string) => createHash("sha256").update(JSON.stringify([profile, destination])).digest("hex");
  const current = (profile: string, destination: string, grant: string) =>
    activeProfile() === profile && patternGrant(profile) === grant && origin() === destination;
  // Keep each short-lived signer in the host only. A new popup can resume
  // an existing request, but cannot choose a key or reuse a previous grant.
  function pending(profile: string, grant: string) {
    return db.prepare(`SELECT site, receipt FROM generation_pending_v1
      WHERE profile=? AND grant_id=? AND expires>? ORDER BY expires DESC`)
      .all(profile, grant, Date.now()).map(row => pendingRow.parse(row));
  }

  return {
    async list(): Promise<SiteGenerationCandidates> {
      const profile = activeProfile();
      if (!profile) return { sites: [] };
      const destination = origin(), scope = scopeFor(profile, destination), grant = patternGrant(profile);
      const hostnames = localSites(profile);
      if (!hostnames.length) return { sites: [], scope };
      if (!grant) return { sites: hostnames.slice(0, 3), scope, needsConsent: true };
      const indexSites = await index(destination, true);
      if (!current(profile, destination, grant)) return { sites: [] };
      if (!indexSites) return { sites: [], scope, indexUnavailable: true };
      const requests = pending(profile, grant).filter(row => hostnames.includes(row.site) && indexSites.has(row.site)).slice(0, 3);
      const supported = [...new Set([...requests.map(row => row.site), ...hostnames.filter(site => indexSites.has(site))])].slice(0, 3);
      const unavailable = hostnames.filter(site => !indexSites.has(site)).slice(0, 3 - supported.length);
      return { sites: [...supported, ...unavailable], scope, unavailable, ...(requests.length && { pending: requests }) };
    },
    async request(input: unknown): Promise<SiteGenerationResult> {
      const { site, scope, receipt } = inputSchema.parse(input);
      const profile = activeProfile();
      const grant = profile && patternGrant(profile);
      if (!profile || !grant) return { state: "unavailable" };
      const destination = origin();
      if (scopeFor(profile, destination) !== scope) return { state: "unavailable" };
      const id = receipt ?? randomUUID();
      if (!receipt) {
        const hostnames = localSites(profile);
        if (!hostnames.includes(site)) return { state: "unavailable" };
        const supported = await index(destination, true);
        if (!current(profile, destination, grant)) return { state: "unavailable" };
        if (!supported) return { state: "index_unavailable" };
        if (!hostnames.filter(hostname => supported.has(hostname)).slice(0, 3).includes(site))
          return { state: "unavailable" };
        const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
        const key = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
        // Atomically reserve before sending. Concurrent popups share the winner.
        db.prepare(`INSERT INTO generation_pending_v1(profile,grant_id,site,receipt,secret,expires)
          SELECT profile,grant_id,?,?,?,? FROM pattern_consent_v2 WHERE profile=? AND grant_id=? AND origin=?
          ON CONFLICT(profile,site) DO UPDATE SET grant_id=excluded.grant_id,receipt=excluded.receipt,
            secret=excluded.secret,expires=excluded.expires WHERE expires<=? OR grant_id<>excluded.grant_id`)
          .run(site, id, key, Date.now() + 15 * 60_000, profile, grant, destination, Date.now());
      }
      const row = db.prepare(`SELECT receipt,secret FROM generation_pending_v1
        WHERE profile=? AND grant_id=? AND site=? AND expires>?`).get(profile, grant, site, Date.now());
      if (!row) return { state: "unavailable" };
      const saved = z.object({ receipt: z.string().uuid(), secret: z.string() }).parse(row);
      if (saved.receipt !== id) return receipt ? { state: "unavailable" } : { state: "requested", receipt: saved.receipt };
      const clear = () => db.prepare("DELETE FROM generation_pending_v1 WHERE profile=? AND site=? AND receipt=?").run(profile, site, id);
      let result: SiteGenerationResult;
      try {
        result = resultSchema.parse(await send(destination, receipt ? "catalog-status" : "catalog-request",
          { v: 1, site, receipt: id }, saved.secret, AbortSignal.timeout(8000)));
      } catch (error) {
        const limit = throttled.safeParse(error);
        if (!limit.success) {
          // An explicit rejection cannot be resumed. A dropped response can.
          if (!receipt && error instanceof Error && Reflect.get(error, "status")) clear();
          throw error;
        }
        result = { state: "throttled", retryAt: limit.data.retryAt };
      }
      if (result.state !== "requested") clear();
      if (!current(profile, destination, grant)) return { state: "unavailable" };
      return result.state === "requested" ? { state: "requested", receipt: id } : result;
    },
  };
}
