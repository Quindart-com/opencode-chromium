import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { PatternSharing } from "../../native-host/src/memory/pattern-sharing.ts";
import { createSiteGeneration } from "../../native-host/src/site-generation.ts";
import { SCHEMA_DDL } from "../../native-host/src/memory/schema.ts";
import type { publisherDemandIndex } from "../../src/site-registry/demand-policy.ts";

test("generation uses local profile rankings and sends only the requested eligible hostname", async () => {
  const db = new Database(":memory:");
  try {
    db.exec(SCHEMA_DDL);
    let profile = "primary", destination = "fixture";
    const patterns = new PatternSharing(db, {
      activeProfile: () => profile, origin: () => destination, tab: async () => ({}), recording: () => true,
    });
    const index: typeof publisherDemandIndex = async () => new Map([
      ["popular.example", []], ["second.example", []], ["other-profile.example", []],
    ]);
    const calls: [string, string, unknown][] = [];
    const keys: Array<Buffer | string> = [];
    let lookups = 0, indexUnavailable = false;
    const generation = createSiteGeneration(db, () => profile, id => patterns.grant(id), {
      origin: () => destination,
      index: async origin => { lookups++; return indexUnavailable ? null : index(origin); },
      send: async (origin, route, input, key) => {
        calls.push([origin, route, input]);
        keys.push(key);
        return { state: route === "catalog-status" ? "ready" : "requested" };
      },
    });
    expect(await generation.list()).toEqual({ sites: [], scope: expect.any(String) });
    expect(lookups).toBe(0);

    function visit(hostname: string, profileId: string, success = true) {
      const action = db.prepare(`INSERT OR IGNORE INTO memory_actions_v2
        (fingerprint, action, hostname, recipe_json, first_seen, last_seen)
        VALUES (?, 'navigate', ?, '{}', 'fixture', 'fixture') RETURNING id`).get(hostname, hostname)
        ?? db.prepare("SELECT id FROM memory_actions_v2 WHERE fingerprint=?").get(hostname);
      const event = db.prepare(`INSERT INTO memory_usage_events (occurred_at, event_type, action_id, success)
        VALUES ('fixture', 'action_recorded', ?, ?)`).run((action as { id: number }).id, Number(success));
      db.prepare("INSERT INTO memory_event_profiles VALUES (?, ?)").run(event.lastInsertRowid, profileId);
    }
    visit("second.example", profile);
    visit("popular.example", profile);
    visit("popular.example", profile);
    visit("unlisted.example", profile);
    visit("other-profile.example", profile, false);
    visit("other-profile.example", "secondary");
    const beforeConsent = await generation.list();
    expect(beforeConsent).toEqual({ sites: ["popular.example", "second.example", "unlisted.example"], scope: expect.any(String), needsConsent: true });
    expect(await generation.request({ site: "second.example", scope: beforeConsent.scope })).toEqual({ state: "unavailable" });
    expect(lookups).toBe(0);
    patterns.configure(profile, true);
    patterns.configure("secondary", true);
    indexUnavailable = true;
    expect(await generation.list()).toEqual({ sites: [], scope: beforeConsent.scope, indexUnavailable: true });
    expect(await generation.request({ site: "second.example", scope: beforeConsent.scope })).toEqual({ state: "index_unavailable" });
    expect(calls).toHaveLength(0);
    indexUnavailable = false;
    const { sites, scope, unavailable } = await generation.list();
    expect(scope).toBe(beforeConsent.scope);
    expect(sites).toEqual(["popular.example", "second.example", "unlisted.example"]);
    expect(unavailable).toEqual(["unlisted.example"]);
    expect(calls).toEqual([]);
    expect(await generation.request({ site: "unlisted.example", scope })).toEqual({ state: "unavailable" });
    profile = "secondary";
    expect(await generation.request({ site: "other-profile.example", scope })).toEqual({ state: "unavailable" });
    profile = "primary";
    destination = "different-fixture";
    expect(await generation.request({ site: "second.example", scope })).toEqual({ state: "unavailable" });
    expect(calls).toEqual([]);
    destination = "fixture";
    const result = await generation.request({ site: "second.example", scope });
    expect(result).toEqual({ state: "requested", receipt: expect.any(String) });
    const { receipt } = result;
    expect(calls).toEqual([["fixture", "catalog-request", { v: 1, site: "second.example", receipt }]]);
    expect(await generation.request({ site: "popular.example", scope, receipt })).toEqual({ state: "unavailable" });
    expect(await generation.request({ site: "second.example", scope, receipt })).toEqual({ state: "ready" });
    expect(calls.at(-1)).toEqual(["fixture", "catalog-status", { v: 1, site: "second.example", receipt }]);
    expect(keys[0]).toBe(keys[1]!);
    const previousLookups = lookups;
    const pending = generation.list();
    patterns.configure(profile, false);
    expect(await pending).toEqual({ sites: [] });
    expect(await generation.list()).toEqual(beforeConsent);
    expect(await generation.request({ site: "second.example", scope })).toEqual({ state: "unavailable" });
    expect(await generation.request({ site: "second.example", scope, receipt })).toEqual({ state: "unavailable" });
    expect(lookups).toBe(previousLookups + 1);
    expect(calls).toHaveLength(2);
  } finally { db.close(); }
});
