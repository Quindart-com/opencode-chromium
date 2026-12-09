import { createHash, generateKeyPairSync } from "node:crypto";
import { z } from "zod";
import type { SiteGenerationCandidates, SiteGenerationState } from "../../src/shared/rpc.ts";
import { catalogSite } from "../../src/site-registry/catalog.ts";
import { configuredRegistryOrigin, signedRegistryRequest } from "../../src/site-registry/client.ts";
import { publisherDemandIndex } from "../../src/site-registry/demand-policy.ts";
import type { Database } from "./memory/database.ts";

const inputSchema = z.strictObject({ site: catalogSite, scope: z.string().regex(/^[a-f0-9]{64}$/) });
const resultSchema = z.strictObject({ state: z.enum(["requested", "ready", "unavailable"] satisfies SiteGenerationState[]) });
const hostnameRow = z.object({ hostname: catalogSite });

export function createSiteGeneration(db: Database, activeProfile: () => string | null, patternGrant: (profile: string) => string | null | undefined, {
  origin = configuredRegistryOrigin, index = publisherDemandIndex, send = signedRegistryRequest,
} = {}) {
  async function candidates(profile: string, destination: string, grant: string): Promise<SiteGenerationCandidates> {
    // Use already-recorded successful actions from this browser profile. The
    // publisher index request is the same anonymous request for every profile.
    const rows = db.prepare(`SELECT a.hostname FROM (
      SELECT e.action_id FROM memory_event_profiles p JOIN memory_usage_events e ON e.id=p.item_id
      WHERE p.profile_id=? AND e.event_type='action_recorded' AND e.success=1
      ORDER BY p.item_id DESC LIMIT 2000
    ) recent JOIN memory_actions_v2 a ON a.id=recent.action_id
      WHERE a.hostname IS NOT NULL GROUP BY a.hostname ORDER BY COUNT(*) DESC, a.hostname`).all(profile);
    const hostnames = rows.flatMap(row => {
      const parsed = hostnameRow.safeParse(row);
      return parsed.success ? [parsed.data.hostname] : [];
    });
    if (!hostnames.length) return { sites: [] };
    const supported = await index(destination);
    if (activeProfile() !== profile || patternGrant(profile) !== grant || origin() !== destination) return { sites: [] };
    const sites = hostnames.filter(hostname => supported.has(hostname)).slice(0, 3);
    return { sites, scope: createHash("sha256").update(JSON.stringify([profile, destination])).digest("hex") };
  }

  return {
    list() {
      const profile = activeProfile();
      const grant = profile && patternGrant(profile);
      return profile && grant ? candidates(profile, origin(), grant) : { sites: [] };
    },
    async request(input: unknown) {
      const { site, scope } = inputSchema.parse(input);
      const profile = activeProfile();
      const grant = profile && patternGrant(profile);
      if (!profile || !grant) return { state: "unavailable" };
      const destination = origin();
      const eligible = await candidates(profile, destination, grant);
      if (eligible.scope !== scope || !eligible.sites.includes(site)) return { state: "unavailable" };
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const result = await send(destination, "catalog-request", { v: 1, site },
        privateKey.export({ format: "pem", type: "pkcs8" }), AbortSignal.timeout(8000));
      return resultSchema.parse(result);
    },
  };
}
