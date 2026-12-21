import type { z } from "zod";
import { BrowserRuntimeError } from "../core/errors.ts";
import { registryRequest } from "./client.ts";
import { operationCatalog, type operationChange } from "./page-operations.ts";

export async function requestOperationCatalog(profile: string, grant: string, site: string, { change, timeoutMs = 5000 }: {
  change?: Omit<z.infer<typeof operationChange>, "v" | "site">; timeoutMs?: number;
} = {}) {
  const result = operationCatalog.parse(await registryRequest(profile,
    change ? "community-publish" : "community", { v: 2, site, ...change }, AbortSignal.timeout(timeoutMs), grant));
  if (result.site !== site) throw new BrowserRuntimeError("SITE_CATALOG_MISMATCH", { code: "SITE_CATALOG_MISMATCH" });
  return result;
}
