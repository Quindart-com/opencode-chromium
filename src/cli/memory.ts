import { embedMemoryTexts } from "../../native-host/src/semantic-search.ts";
import { openLocalMemoryStore } from "../memory/local-store.ts";
import { formatBytes,record,valueAfter } from "../shared/values.ts";

function parseCount(value: string | undefined, fallback: number, maximum: number, label: string) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${label} must be an integer between 1 and ${maximum}.`);
  }
  return parsed;
}

export async function runMemoryCommand(argv: string[]) {
  const [subcommand = "status", ...rest] = argv;
  const json = rest.includes("--json");
  const store = openLocalMemoryStore();
  let result;

  try {
    switch (subcommand) {
      case "enable":
      case "disable":
      case "pause":
      case "resume":
      case "status": {
        result = store[subcommand]();
        break;
      }
      case "list": {
        result = store.list({ limit: parseCount(rest.find(value => /^\d+$/.test(value)), 50, 200, "Limit") });
        break;
      }
      case "show": {
        const target = rest.find((value: string) => !value.startsWith("--"));
        if (!target) throw new Error("memory show requires a fingerprint or id.");
        const numeric = Number(target);
        result = Number.isInteger(numeric) && numeric > 0 ? store.showSignature(numeric) : store.showSignature(target);
        break;
      }
      case "search": {
        const query = rest.find((value: string) => !value.startsWith("--"));
        if (!query) throw new Error("memory search requires a query string.");
        const kind = valueAfter(rest, "--kind");
        result = await store.search({
          query,
          limit: parseCount(valueAfter(rest, "--k"), 8, 20, "k"),
          kind: kind && ["all", "action", "chain"].includes(kind) ? kind : "all",
          hostname: rest.includes("--hostname") ? valueAfter(rest, "--hostname") : null,
        });
        break;
      }
      case "chains": {
        const target = rest.find((value: string) => !value.startsWith("--"));
        if (target && target !== "list") {
          const numeric = Number(target);
          result = Number.isInteger(numeric) && numeric > 0 ? store.chainShow(numeric) : store.chainShow(target);
        } else {
          result = store.chainsList({ limit: parseCount(rest.find(value => /^\d+$/.test(value)), 20, 200, "Limit") });
        }
        break;
      }
      case "prune": {
        const days = rest.includes("--days")
          ? parseCount(valueAfter(rest, "--days"), Number(store.meta.purge_days ?? 7), 365, "Purge days")
          : undefined;
        result = store.prune({ days });
        break;
      }
      case "reindex": {
        result = await store.reindex({ embed: async (texts) => embedMemoryTexts(texts) });
        break;
      }
      case "config": {
        const action = rest[0];
        if (action === "get") {
          const key = rest[1];
          const status = store.status();
          const keys: Record<string, unknown> = {
            quota_bytes: status.quota_bytes,
            purge_days: status.purge_days,
            power_user: status.power_user,
            model_id: status.model_id,
            dims: status.dims,
            enabled: status.enabled,
            paused: status.paused,
          };
          if (key) {
            if (!(key in keys)) throw new Error(`Unknown config key: ${key}`);
            result = { key, value: keys[key] };
          } else {
            result = { config: keys };
          }
        } else if (action === "set") {
          const key = String(rest[1] ?? "").replace(/-/g, "_");
          const value = rest[2];
          if (!key || value === undefined) throw new Error("memory config set requires a key and value.");
          const parsed = key === "power_user" ? value === "true" || value === "1" : Number(value);
          result = store.configure({
            quota_bytes: key === "quota_bytes" && typeof parsed === "number" ? parsed : undefined,
            purge_days: key === "purge_days" && typeof parsed === "number" ? parsed : undefined,
            power_user: key === "power_user" && typeof parsed === "boolean" ? parsed : undefined,
          });
        } else {
          throw new Error("memory config requires 'get' or 'set'.");
        }
        break;
      }
      case "delete": {
        if (!rest.includes("--yes")) throw new Error("memory delete requires --yes to confirm.");
        result = await store.hardDelete();
        break;
      }
      case "help": {
        console.log("opencode-chromium memory <command> [options]");
        return;
      }
      default: {
        throw new Error(`Unknown memory command: ${subcommand}`);
      }
    }
  } finally {
    try {
      store.close();
    } catch {
      // already closed (hardDelete closes internally)
    }
  }

  console.log(json || subcommand === "delete" ? JSON.stringify(result, null, 2) : prettyStatus(result, subcommand));
}

function prettyStatus(input: unknown, subcommand: string) {
  const result = record(input);
  const counts = record(result.counts);
  if (subcommand === "status" && result?.counts) {
    const rate = Number(counts.confirmed_total ?? 0) + Number(counts.failed_total ?? 0) > 0
      ? Math.round((Number(counts.confirmed_total ?? 0) / (Number(counts.confirmed_total ?? 0) + Number(counts.failed_total ?? 0))) * 100)
      : 100;
    return [
      `enabled:      ${result.enabled}`,
      `paused:       ${result.paused}`,
      `health:       ${result.health}`,
      `profile:      ${result.profile}`,
      `model:        ${result.model_id ?? "not loaded"} (${result.dims ?? "?"} dims)`,
      `signatures:   ${counts.signatures}`,
      `chains:       ${counts.chains}`,
      `negatives:    ${counts.failure_contexts}`,
      `success rate: ${rate}% (${Number(counts.confirmed_total ?? 0)} confirmed / ${Number(counts.failed_total ?? 0)} failed)`,
      `memory hits:  ${result.memory_hits}`,
      `quota:        ${formatBytes(Number(result.quota_bytes))} (${formatBytes(Number(result.bytes_used))} used)${result.over_quota ? " OVER" : ""}`,
      `purge:        every ${result.purge_days} days${result.power_user ? " (power user)" : ""}`,
      `last prune:   ${result.last_prune_at ?? "never"}`,
    ].join("\n");
  }
  return JSON.stringify(result, null, 2);
}
