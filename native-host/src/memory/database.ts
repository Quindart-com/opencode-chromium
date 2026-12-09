import { z } from "zod";
import type { EmbeddingResult } from "./embedding-service.ts";
export type SqlValue = string | number | bigint | Uint8Array | null;

export interface Statement {
  finalize?(): void;
  run(...parameters: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...parameters: SqlValue[]): unknown;
  all(...parameters: SqlValue[]): unknown[];
}

export interface Database {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
  close(finalizeStatements?: boolean): void;
}

/** Structural store contract shared by memory helpers. */
export interface MemoryStorePort {
  readonly db: Database;
  readonly meta: Record<string, unknown>;
  readonly open?: boolean;
  writeMeta?(key: string, value: unknown): unknown;
  noteEmbeddingAttempt?(count: number): unknown;
  noteEmbeddingFailure?(error: unknown): unknown;
  usageEvent?(event: { eventType: string; stepsReused?: number; profileId?: string | null }): unknown;
  touchFailureHits?(fingerprints: string[]): unknown;
  reindex(options: { embed: (texts: string[]) => Promise<EmbeddingResult> }): Promise<unknown> | unknown;
}

export type CompositionStore = Pick<MemoryStorePort, "db" | "meta">;

export function integerField(value: unknown, key: string): number {
  if (value === null || typeof value !== "object" || !(key in value)) throw new Error(`Missing database field: ${key}`);
  const field = Reflect.get(value, key);
  if (typeof field !== "number" && typeof field !== "bigint" && field !== null) throw new Error(`Invalid database field: ${key}`);
  const number = Number(field ?? 0);
  if (!Number.isSafeInteger(number)) throw new Error(`Database count is out of range: ${key}`);
  return number;
}

function fields<K extends string, S extends z.ZodType>(schema: S, ...names: K[]) {
  return Object.fromEntries(names.map(name => [name, schema])) as Record<K, S>;
}

const rowFields = {
  ...fields(z.string(),
    "key", "value", "fingerprint", "signature", "capability", "verb", "first_seen", "last_seen",
    "error_code", "occurred_at", "steps_json", "action", "recipe_json", "safe_summary", "event_type", "profile_id"),
  ...fields(z.string().nullable(),
    "hostname", "label", "model_id", "source_session", "last_hit_at", "intent", "source_sessions",
    "merged_of", "target_label", "target_role", "embedding_profile", "reason", "browser_name"),
  ...fields(z.number(),
    "id", "confirmed_count", "failed_count", "signature_id", "count", "item_id", "n", "signatures", "chains",
    "failure_contexts", "confirmed", "failed", "actions_v2", "chains_v2", "executions_v2", "failed_executions_v2",
    "negative_actions_v2", "usage_events", "context_count"),
  ...fields(z.number().nullable(),
    "step_index", "chain_id", "replaced_by", "supersedes", "action_id", "success", "duration_ms", "steps_reused",
    "search_queries", "matches_returned", "replay_attempts", "replay_successes", "replay_failures", "replay_rejections"),
  embedding: z.instanceof(Uint8Array).nullable(),
};
export function sqlProjection<const K extends readonly (keyof typeof rowFields)[]>(...keys: K) {
  const shape = Object.fromEntries(keys.map(key => [key, rowFields[key]])) as Pick<typeof rowFields, K[number]>;
  return z.object(shape);
}
export function prepareRows<T>(db: Database, sql: string, schema: z.ZodType<T>) {
  const statement = db.prepare(sql);
  const get = (...parameters: SqlValue[]): T | undefined => {
    const row = statement.get(...parameters);
    return row === undefined || row === null ? undefined : schema.parse(row);
  };
  return { run: statement.run.bind(statement), get,
    requiredGet(...parameters: SqlValue[]): T { const row = get(...parameters); if (!row) throw new Error("Expected database row was not found"); return row; },
    all: (...parameters: SqlValue[]): T[] => statement.all(...parameters).map(row => schema.parse(row)),
  };
}

/** Cache compiled SQL with bounded ownership; finalize all statements before closing. */
export function managedDatabase(driver: Database, capacity = 64): Database {
  const statements = new Map<string, Statement>();
  let closed = false;
  const statement = (sql: string): Statement => {
    if (closed) throw new Error("Database has closed");
    let value = statements.get(sql);
    if (value) statements.delete(sql);
    else value = driver.prepare(sql);
    statements.set(sql, value);
    while (statements.size > capacity) {
      const first = statements.entries().next();
      if (first.done) break;
      statements.delete(first.value[0]);
      first.value[1].finalize?.();
    }
    return value;
  };
  return {
    exec(sql) { if (closed) throw new Error("Database has closed"); return driver.exec(sql); },
    prepare(sql) { return { run: (...p) => statement(sql).run(...p), get: (...p) => statement(sql).get(...p), all: (...p) => statement(sql).all(...p) }; },
    close() { if (closed) return; closed = true; try { for (const value of statements.values()) value.finalize?.(); } finally { statements.clear(); driver.close(); } },
  };
}
