import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { z } from "zod";
import { configuredRegistryOrigin, signedRegistryRequest } from "../../../src/site-registry/client.ts";
import { catalogSite } from "../../../src/site-registry/catalog.ts";
import { publisherDemandSite } from "../../../src/site-registry/demand-policy.ts";
import { demandThresholds, patternForPage, patternSites, patternWindow, validPattern, type PatternSite } from "../../../src/site-registry/patterns.ts";
import { inTransaction } from "./config.ts";
import type { Database } from "./database.ts";

const signerRow = z.object({ id: z.string(), site: z.enum(patternSites), period: z.number(),
  origin: z.string(), grant_id: z.string(), secret: z.string(), withdrawing: z.number(), attempts: z.number() });
const demandRow = z.object({ id: z.string(), site: catalogSite, period: z.number(), origin: z.string(), grant_id: z.string(),
  secret: z.string().nullable(), withdrawing: z.number(), attempts: z.number(), uses: z.number() });
const newSigner = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
type TabInfo = { id?: unknown; url?: unknown; incognito?: unknown; controlled?: unknown; sessionId?: unknown; pendingUrl?: unknown };
type Ticket = { profile: string; sessionId: string; tabId: number; url: string; grant: string; until: number } & (
  { kind: "pattern"; site: PatternSite; task: string } | { kind: "demand"; site: string }
);
type Dependencies = { origin(): string; now(): number; send: typeof signedRegistryRequest; disableReads?(profile: string): void;
  demandSite(origin: string, url: string): Promise<string | null>;
  tab(sessionId: string, tabId: number): Promise<TabInfo>; activeProfile(): string | null; recording(): boolean };
type Options = Pick<Dependencies, "tab" | "activeProfile" | "recording"> & Partial<Dependencies>;

export class PatternSharing {
  private readonly deps: Dependencies;
  private readonly tickets = new Map<string, Ticket>();
  private sending: { profile: string; controller: AbortController } | null = null;
  constructor(private db: Database, options: Options) {
    this.deps = { now: Date.now, send: signedRegistryRequest, origin: configuredRegistryOrigin, demandSite: publisherDemandSite, ...options };
    inTransaction(db, () => db.exec(`
      CREATE TABLE IF NOT EXISTS pattern_consent_v1 (
        profile TEXT NOT NULL, origin TEXT NOT NULL, grant_id TEXT NOT NULL, PRIMARY KEY(profile, origin));
      CREATE TABLE IF NOT EXISTS pattern_consent_v2 (
        profile TEXT PRIMARY KEY, origin TEXT NOT NULL, grant_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pattern_signers_v1 (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL, origin TEXT NOT NULL, grant_id TEXT NOT NULL,
        site TEXT NOT NULL, period INTEGER NOT NULL, secret TEXT NOT NULL, withdrawing INTEGER NOT NULL DEFAULT 0,
        attempted INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        UNIQUE(profile, origin, grant_id, site, period));
      CREATE INDEX IF NOT EXISTS pattern_due_v1 ON pattern_signers_v1(profile,origin,due);
      CREATE TABLE IF NOT EXISTS pattern_tasks_v1 (
        signer TEXT NOT NULL REFERENCES pattern_signers_v1(id) ON DELETE CASCADE,
        task TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(signer,task));
      CREATE TABLE IF NOT EXISTS pattern_usage_v2 (
        id TEXT PRIMARY KEY,
        profile TEXT NOT NULL, origin TEXT NOT NULL, grant_id TEXT NOT NULL,
        site TEXT NOT NULL, period INTEGER NOT NULL, uses INTEGER NOT NULL, secret TEXT,
        delivered INTEGER NOT NULL DEFAULT 0, withdrawing INTEGER NOT NULL DEFAULT 0,
        attempted INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        UNIQUE(profile, origin, grant_id, site, period));
      CREATE INDEX IF NOT EXISTS pattern_usage_period_v2 ON pattern_usage_v2(period);
      CREATE INDEX IF NOT EXISTS pattern_usage_due_v2 ON pattern_usage_v2(profile,origin,due);
      CREATE TABLE IF NOT EXISTS pattern_preferences_v1 (profile TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO pattern_preferences_v1 SELECT profile FROM pattern_consent_v1;
      INSERT OR IGNORE INTO pattern_preferences_v1 SELECT profile FROM pattern_signers_v1;
      DELETE FROM pattern_consent_v1;
      DELETE FROM pattern_usage_v2 WHERE attempted=0 AND grant_id NOT IN (SELECT grant_id FROM pattern_consent_v2);
      UPDATE pattern_usage_v2 SET withdrawing=1,due=0,attempts=0 WHERE withdrawing=0 AND grant_id NOT IN (SELECT grant_id FROM pattern_consent_v2);
      DELETE FROM pattern_signers_v1 WHERE attempted=0 AND grant_id NOT IN (SELECT grant_id FROM pattern_consent_v2);
      DELETE FROM pattern_tasks_v1 WHERE signer IN (SELECT id FROM pattern_signers_v1 WHERE grant_id NOT IN (SELECT grant_id FROM pattern_consent_v2));
      UPDATE pattern_signers_v1 SET withdrawing=1,due=0,attempts=0
        WHERE withdrawing=0 AND grant_id NOT IN (SELECT grant_id FROM pattern_consent_v2);`));
  }

  private origin() {
    try { return this.deps.origin(); } catch { return null; }
  }
  consentScope(profile: string) {
    const origin = this.origin();
    return origin ? createHash("sha256").update(JSON.stringify([profile, origin])).digest("hex") : null;
  }
  hasConsent(profile: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM pattern_consent_v2 WHERE profile=?").get(profile));
  }
  reconcileDestination(profile: string) {
    if (this.hasConsent(profile) && !this.grant(profile)) this.configure(profile, false, true);
  }
  grant(profile: string) {
    const origin = this.origin();
    if (!origin) return null;
    const row = this.db.prepare("SELECT grant_id FROM pattern_consent_v2 WHERE profile=? AND origin=?").get(profile, origin);
    return row ? z.object({ grant_id: z.string() }).parse(row).grant_id : null;
  }
  /** True once the profile has chosen a contribution setting, even if it later turned sharing off. */
  chosen(profile: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM pattern_preferences_v1 WHERE profile=?").get(profile));
  }
  /**
   * Turning on Action Memory next to its sharing note is the agreement. Profiles that
   * already chose keep their setting, so an opt-out survives later Action Memory changes.
   */
  applyDefault(profile: string) {
    const origin = this.origin();
    if (!origin) return false;
    inTransaction(this.db, () => {
      const inserted = this.db.prepare("INSERT OR IGNORE INTO pattern_preferences_v1 VALUES(?)").run(profile);
      if (Number(inserted.changes)) {
        this.db.prepare("INSERT INTO pattern_consent_v2 VALUES(?,?,?)").run(profile, origin, randomUUID());
      }
    });
    return true;
  }
  configure(profile: string, enable: boolean, staleOnly = false, enableReads?: () => void) {
    const origin = this.origin();
    if (enable && !origin) throw Error("Configure the registry before enabling pattern sharing.");
    inTransaction(this.db, () => {
      if (staleOnly && this.grant(profile)) return;
      this.db.prepare("INSERT OR IGNORE INTO pattern_preferences_v1 VALUES(?)").run(profile);
      if (enable && origin) {
        if (this.hasConsent(profile) && !this.grant(profile)) throw Error("Withdraw the previous contribution setting first.");
        this.db.prepare("INSERT OR IGNORE INTO pattern_consent_v2 VALUES(?,?,?)").run(profile, origin, randomUUID());
        enableReads?.();
      } else {
        // Also revoke a previously configured destination after a destination change.
        this.deps.disableReads?.(profile);
        this.db.prepare("DELETE FROM pattern_consent_v2 WHERE profile=?").run(profile);
        this.db.prepare("DELETE FROM pattern_usage_v2 WHERE profile=? AND attempted=0").run(profile);
        this.db.prepare("UPDATE pattern_usage_v2 SET withdrawing=1,due=0,attempts=0 WHERE profile=?").run(profile);
        this.db.prepare("DELETE FROM pattern_signers_v1 WHERE profile=? AND attempted=0").run(profile);
        this.db.prepare("DELETE FROM pattern_tasks_v1 WHERE signer IN (SELECT id FROM pattern_signers_v1 WHERE profile=?)").run(profile);
        this.db.prepare("UPDATE pattern_signers_v1 SET withdrawing=1,due=0,attempts=0 WHERE profile=?").run(profile);
      }
    });
    if (!enable) {
      if (this.sending?.profile === profile) this.sending.controller.abort();
      for (const [key, ticket] of this.tickets) if (ticket.profile === profile) this.tickets.delete(key);
    }
    return Boolean(this.grant(profile));
  }

  private async page(profile: string, sessionId: string, tabId: number) {
    if (this.deps.activeProfile() !== profile || !this.deps.recording()) return null;
    const tab = await this.deps.tab(sessionId, tabId);
    return this.deps.activeProfile() === profile && tab.id === tabId && tab.controlled === true &&
      tab.incognito === false && !tab.pendingUrl && tab.sessionId === sessionId && typeof tab.url === "string" ? tab.url : null;
  }
  async begin(profile: string, grant: string, sessionId: string, tabId: number, label: string, allowDemand = false) {
    if (label.length > 120 || this.grant(profile) !== grant) return null;
    const url = await this.page(profile, sessionId, tabId);
    const origin = this.origin();
    if (!url || !origin) return null;
    const demandSite = allowDemand ? await this.deps.demandSite(origin, url) : null;
    const pattern = demandSite ? null : patternForPage(url, label);
    if ((!pattern && !demandSite) || this.grant(profile) !== grant) return null;
    const id = randomUUID();
    if (this.tickets.size >= 128) this.tickets.delete(this.tickets.keys().next().value!);
    const bound = { profile, sessionId, tabId, url, grant, until: this.deps.now() + 60000 };
    this.tickets.set(id, pattern ? { ...bound, kind: "pattern", ...pattern } : { ...bound, kind: "demand", site: demandSite! });
    return id;
  }
  async beginRead(profile: string, grant: string, sessionId: string, tabId: number, label: string) {
    const ticket = await this.begin(profile, grant, sessionId, tabId, label, true);
    return ticket && this.tickets.get(ticket)?.kind === "demand" ? { ticket, demand: true } : ticket;
  }
  async confirm(profile: string, id: string, sessionId: string, tabId: number, observation?: { url: string; record(site: PatternSite, task: string): boolean }) {
    const ticket = this.tickets.get(id);
    this.tickets.delete(id);
    if (!ticket || ticket.profile !== profile || ticket.sessionId !== sessionId || ticket.tabId !== tabId ||
        ticket.until < this.deps.now() || ticket.grant !== this.grant(profile)) return;
    if ((ticket.kind === "demand" && !observation) || (observation && observation.url !== ticket.url) ||
        await this.page(profile, sessionId, tabId) !== ticket.url) return;
    const origin = this.origin();
    if (!origin) return;
    inTransaction(this.db, () => {
      if (ticket.grant !== this.grant(profile) || !this.deps.recording() || this.deps.activeProfile() !== profile) return;
      const period = patternWindow(this.deps.now());
      const key = [profile, origin, ticket.grant, ticket.site, period] as const;
      if (ticket.kind === "demand") {
        const row = this.db.prepare(`INSERT INTO pattern_usage_v2(id,profile,origin,grant_id,site,period,uses) VALUES(?,?,?,?,?,?,1)
          ON CONFLICT(profile,origin,grant_id,site,period) DO UPDATE SET uses=MIN(12,uses+1) RETURNING id,uses,secret`).get(randomUUID(), ...key);
        const usage = z.object({ id: z.string(), uses: z.number(), secret: z.string().nullable() }).parse(row);
        if (usage.uses === 2 && !usage.secret) this.db.prepare("UPDATE pattern_usage_v2 SET secret=? WHERE id=?").run(newSigner(), usage.id);
        return;
      }
      if (observation && !observation.record(ticket.site, ticket.task)) return;
      const existing = this.db.prepare("SELECT id FROM pattern_signers_v1 WHERE profile=? AND origin=? AND grant_id=? AND site=? AND period=?").get(...key);
      const signer = existing ? z.object({ id: z.string() }).parse(existing).id : randomUUID();
      if (!existing) {
        this.db.prepare("INSERT INTO pattern_signers_v1(id,profile,origin,grant_id,site,period,secret) VALUES(?,?,?,?,?,?,?)").run(signer, ...key, newSigner());
      }
      this.db.prepare("INSERT OR IGNORE INTO pattern_tasks_v1(signer,task) VALUES(?,?)").run(signer, ticket.task);
    });
  }

  async flush() {
    if (this.sending) return;
    const profile = this.deps.activeProfile(), origin = this.origin(), now = this.deps.now();
    this.db.prepare("DELETE FROM pattern_signers_v1 WHERE period < ?").run(patternWindow(now) - 1);
    this.db.prepare("DELETE FROM pattern_usage_v2 WHERE period < ?").run(patternWindow(now) - 1);
    if (!profile) return;
    this.reconcileDestination(profile);
    const grant = this.grant(profile);
    if (await this.flushDemand(profile, origin, this.deps.recording() ? grant : null, now) || this.sending) return;
    const pending = this.db.prepare(`SELECT * FROM pattern_signers_v1 s WHERE profile=? AND due<=? AND
      (withdrawing=1 OR (origin=? AND grant_id=? AND EXISTS(SELECT 1 FROM pattern_tasks_v1 t WHERE t.signer=s.id AND delivered=0)))
      ORDER BY withdrawing DESC, due LIMIT 1`).get(profile, now, origin, this.deps.recording() ? grant : null);
    if (!pending) return;
    const row = signerRow.parse(pending);
    const tasks = this.db.prepare("SELECT task FROM pattern_tasks_v1 WHERE signer=? AND delivered=0 ORDER BY task LIMIT 8").all(row.id)
      .map(value => z.object({ task: z.string() }).parse(value).task);
    if (!row.withdrawing && (!tasks.length || !tasks.every(task => validPattern(row.site, task)))) return;
    const payload = { v: 1, site: row.site, window: row.period, ...(row.withdrawing ? {} : { tasks }) };
    const controller = new AbortController();
    this.sending = { profile, controller };
    try {
      // Claim before transport. If the host dies after sending, opt-out still schedules deletion.
      const lease = this.db.prepare("UPDATE pattern_signers_v1 SET attempted=1,due=? WHERE id=? AND due<=? AND withdrawing=? AND (withdrawing=1 OR EXISTS(SELECT 1 FROM pattern_consent_v2 WHERE profile=? AND origin=? AND grant_id=?))")
        .run(now + 60000, row.id, now, row.withdrawing, profile, row.origin, row.grant_id);
      if (!Number(lease.changes)) return;
      const result = await this.deps.send(row.origin, row.withdrawing ? "forget-patterns" : "patterns", payload, row.secret, controller.signal);
      z.strictObject({ ok: z.literal(true) }).parse(result);
      inTransaction(this.db, () => {
        if (row.withdrawing) this.db.prepare("DELETE FROM pattern_signers_v1 WHERE id=?").run(row.id);
        else {
          for (const task of tasks) this.db.prepare("UPDATE pattern_tasks_v1 SET delivered=1 WHERE signer=? AND task=?").run(row.id, task);
          this.db.prepare("UPDATE pattern_signers_v1 SET attempts=0,due=0 WHERE id=? AND withdrawing=0").run(row.id);
        }
      });
    } catch {
      const delay = Math.min(24 * 3600000, 60000 * 2 ** Math.min(11, row.attempts));
      this.db.prepare("UPDATE pattern_signers_v1 SET due=?,attempts=attempts+1 WHERE id=? AND withdrawing=?").run(now + delay, row.id, row.withdrawing);
    } finally { this.sending = null; }
  }
  private async flushDemand(profile: string, origin: string | null, grant: string | null, now: number) {
    const pending = this.db.prepare(`SELECT * FROM pattern_usage_v2 WHERE profile=? AND due<=? AND secret IS NOT NULL
      AND (withdrawing=1 OR (origin=? AND grant_id=? AND delivered < CASE WHEN uses>=12 THEN 12 WHEN uses>=5 THEN 5 WHEN uses>=2 THEN 2 ELSE 0 END))
      ORDER BY withdrawing DESC, due LIMIT 1`).get(profile, now, origin, grant);
    if (!pending) return false;
    const row = demandRow.parse(pending);
    const weight = demandThresholds.reduce<number>((last, threshold) => threshold <= row.uses ? threshold : last, 0);
    if (!row.secret || !weight) return false;
    const payload = { v: 2, site: row.site, window: row.period, ...(row.withdrawing ? {} : { weight }) };
    const controller = new AbortController();
    this.sending = { profile, controller };
    try {
      const claimed = this.db.prepare("UPDATE pattern_usage_v2 SET attempted=1,due=? WHERE id=? AND due<=? AND withdrawing=? AND (withdrawing=1 OR EXISTS(SELECT 1 FROM pattern_consent_v2 WHERE profile=? AND origin=? AND grant_id=?))")
        .run(now + 60000, row.id, now, row.withdrawing, profile, row.origin, row.grant_id);
      if (!Number(claimed.changes)) return false;
      const result = await this.deps.send(row.origin, row.withdrawing ? "forget-patterns" : "patterns", payload, row.secret, controller.signal);
      z.strictObject({ ok: z.literal(true) }).parse(result);
      if (row.withdrawing) this.db.prepare("DELETE FROM pattern_usage_v2 WHERE id=?").run(row.id);
      else this.db.prepare("UPDATE pattern_usage_v2 SET delivered=?,attempts=0,due=0 WHERE id=? AND withdrawing=0").run(weight, row.id);
    } catch {
      const delay = Math.min(24 * 3600000, 60000 * 2 ** Math.min(11, row.attempts));
      this.db.prepare("UPDATE pattern_usage_v2 SET due=?,attempts=attempts+1 WHERE id=? AND withdrawing=?").run(now + delay, row.id, row.withdrawing);
    } finally { this.sending = null; }
    return true;
  }
  close() {
    this.tickets.clear();
    this.sending?.controller.abort();
  }
}
