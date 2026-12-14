import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { withRuntimeLock } from "../control/state.ts";
import { atomicWrite } from "../management/transaction.ts";
import { siteGenerationDirectory, siteGrant } from "./client.ts";
import { operationCatalog, type PageOperation } from "./page-operations.ts";

type Target = { profile: string; grant: string; url: URL };
function localFile(target: Target) {
  const key = createHash("sha256").update(JSON.stringify([target.grant, target.url.hostname])).digest("hex");
  return path.join(siteGenerationDirectory(target.profile), key + ".json");
}
export function local(target: Target): z.infer<typeof operationCatalog> {
  const file = localFile(target);
  if (!fs.existsSync(file)) return { v: 2, site: target.url.hostname, revision: 0, operations: null, pending: null };
  return operationCatalog.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

export function saveLocal(target: Target, base: number, next: PageOperation[]) {
  const site = target.url.hostname;
  const file = localFile(target);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withRuntimeLock(path.dirname(file), () => {
    if (siteGrant(target.profile) !== target.grant) throw Error("SITE_REGISTRY_DISABLED");
    if (local(target).revision !== base) throw Error("SITE_STALE_REVISION");
    atomicWrite(file, JSON.stringify({ v: 2, site, revision: base + 1, operations: next, pending: null }));
    return { site, revision: base + 1, state: "local" };
  }, "operations.lock");
}
