import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { z } from "zod";
import type { SiteGenerationCandidates, SiteGenerationState } from "../../src/shared/rpc.ts";
import { catalogSite } from "../../src/site-registry/catalog.ts";
import { configuredRegistryOrigin, signedRegistryRequest } from "../../src/site-registry/client.ts";
import { publisherDemandIndex } from "../../src/site-registry/demand-policy.ts";
import type { Database } from "./memory/database.ts";

const inputSchema = z.strictObject({ site: catalogSite, scope: z.string().regex(/^[a-f0-9]{64}$/), receipt: z.string().uuid().optional() });
const resultSchema = z.strictObject({ state: z.enum(["requested", "ready", "unavailable"] satisfies SiteGenerationState[]) });
const hostnameRow = z.object({ hostname: catalogSite });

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
  const requests = new Map<string, { site: string; scope: string; grant: string; key: string; expires: number }>();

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
      const supported = hostnames.filter(site => indexSites.has(site)).slice(0, 3);
      const unavailable = hostnames.filter(site => !indexSites.has(site)).slice(0, 3 - supported.length);
      return { sites: [...supported, ...unavailable], scope, unavailable };
    },
    async request(input: unknown): Promise<{ state: SiteGenerationState; receipt?: string }> {
      const { site, scope, receipt } = inputSchema.parse(input);
      const profile = activeProfile();
      const grant = profile && patternGrant(profile);
      if (!profile || !grant) return { state: "unavailable" };
      const destination = origin();
      if (scopeFor(profile, destination) !== scope) return { state: "unavailable" };
      if (receipt) {
        const previous = requests.get(receipt);
        if (!previous || previous.site !== site || previous.scope !== scope || previous.grant !== grant || previous.expires <= Date.now())
          return { state: "unavailable" };
        const result = resultSchema.parse(await send(destination, "catalog-status", { v: 1, site, receipt }, previous.key, AbortSignal.timeout(8000)));
        if (result.state !== "requested") requests.delete(receipt);
        return current(profile, destination, grant) ? result : { state: "unavailable" };
      }
      const hostnames = localSites(profile);
      if (!hostnames.includes(site)) return { state: "unavailable" };
      const supported = await index(destination, true);
      if (!current(profile, destination, grant)) return { state: "unavailable" };
      if (!supported) return { state: "index_unavailable" };
      if (!hostnames.filter(hostname => supported.has(hostname)).slice(0, 3).includes(site))
        return { state: "unavailable" };
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const key = privateKey.export({ format: "pem", type: "pkcs8" }), id = randomUUID();
      const result = resultSchema.parse(await send(destination, "catalog-request", { v: 1, site, receipt: id }, key, AbortSignal.timeout(8000)));
      if (!current(profile, destination, grant)) return { state: "unavailable" };
      if (result.state !== "requested") return result;
      if (requests.size >= 32) requests.delete(requests.keys().next().value!);
      requests.set(id, { site, scope, grant, key, expires: Date.now() + 15 * 60_000 });
      return { ...result, receipt: id };
    },
  };
}
