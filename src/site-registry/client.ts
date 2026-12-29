import { createHash, generateKeyPairSync, randomUUID, sign, createPublicKey } from "node:crypto";
import fs from "node:fs";
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import type { TcpNetConnectOpts } from "node:net";
import path from "node:path";
import { z } from "zod";
import { runtimeDirectory } from "../control/state.ts";
import { communitySite } from "./catalog.ts";
import { validPatternBatch } from "./patterns.ts";

export type CatalogRoute = "catalog-index" | "catalog-site" | "catalog-job" | "catalog-propose";
type ReadRoute = "community" | "community-publish" | "lookup" | "submit" | "withdraw" | CatalogRoute;
const productionRegistryOrigin = "https://fabulous-rooster-260.convex.site";
function validOrigin(origin: string) {
  if (origin.endsWith("/")) return false;
  try {
    const url = new URL(origin);
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && Boolean(url.port);
  } catch { return false; }
}

export function configuredRegistryOrigin() {
  let origin = process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN;
  if (!origin) {
    try { origin = fs.readFileSync(path.join(runtimeDirectory(), "site-registry-origin"), "utf8").trim(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      origin = productionRegistryOrigin;
    }
  }
  if (!origin || !validOrigin(origin))
    throw Object.assign(new Error("SITE_REGISTRY_UNCONFIGURED"), { code: "SITE_REGISTRY_UNCONFIGURED", retryable: false });
  return origin;
}
const identityPaths = (profile: string) => {
  if (!profile || profile.length > 256) throw Error("A browser profile is required");
  const dir = path.join(
    runtimeDirectory(),
    "site-registry",
    createHash("sha256").update(profile).digest("hex"),
  );
  return { dir, key: path.join(dir, "install.pem"), enabled: path.join(dir, "enabled-v2"), legacy: path.join(dir, "enabled") };
};
export function siteGenerationDirectory(profile: string) {
  return path.join(identityPaths(profile).dir, "generation");
}
export function siteGrant(profile: string) {
  try {
    const grant = fs.readFileSync(identityPaths(profile).enabled, "utf8");
    return grant.startsWith(configuredRegistryOrigin() + "\n") ? grant : null;
  } catch (e) {
    if (["ENOENT", "SITE_REGISTRY_UNCONFIGURED"].includes((e as NodeJS.ErrnoException).code ?? "")) return null;
    throw e;
  }
}
export function siteEnabled(profile: string) {
  return siteGrant(profile) !== null;
}
export function configureSite(profile: string, enabled: boolean, includePackages = false) {
  const files = identityPaths(profile);
  fs.rmSync(files.legacy, { force: true });
  if (!enabled) {
    fs.rmSync(files.enabled, { force: true });
    const directory = siteGenerationDirectory(profile);
    if (fs.existsSync(directory)) {
      for (const name of fs.readdirSync(directory))
        if (/^[a-f0-9]{64}\.json$/.test(name)) fs.rmSync(path.join(directory, name), { force: true });
    }
    return;
  }
  const origin = configuredRegistryOrigin();
  fs.mkdirSync(files.dir, { mode: 0o700, recursive: true });
  if (!fs.existsSync(files.key)) {
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const pending = files.key + "." + randomUUID();
    fs.writeFileSync(pending, pair.privateKey.export({ format: "pem", type: "pkcs8" }), {
      mode: 0o600,
      flag: "wx",
    });
    try {
      fs.linkSync(pending, files.key);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      fs.unlinkSync(pending);
    }
  }
  const current = siteGrant(profile);
  if (current !== null && (!includePackages || current.endsWith("\npublic-packages-v1"))) return;
  const pending = files.enabled + "." + randomUUID();
  try {
    fs.writeFileSync(pending, origin + "\n" + randomUUID() + (includePackages ? "\npublic-packages-v1" : ""), { mode: 0o600, flag: "wx" });
    fs.renameSync(pending, files.enabled);
  } finally { fs.rmSync(pending, { force: true }); }
}
export async function registryRequest(
  profile: string,
  route: ReadRoute,
  input: unknown,
  signal?: AbortSignal,
  expectedGrant?: string,
) {
  const files = identityPaths(profile);
  const grant = siteGrant(profile);
  if (expectedGrant !== undefined && grant !== expectedGrant) throw Error("SITE_REGISTRY_DISABLED");
  const registryOrigin = grant?.split("\n")[0];
  if (!registryOrigin) throw Error("SITE_REGISTRY_DISABLED");
  return signedRegistryRequest(registryOrigin, route, input, fs.readFileSync(files.key), signal);
}

export function openRegistryResponse(url: string, options: RequestOptions, body?: string) {
  // Give each address family time to connect on a slower network.
  const connection: Pick<TcpNetConnectOpts, "autoSelectFamily" | "autoSelectFamilyAttemptTimeout"> = {
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 1500,
  };
  const transport = url.startsWith("https:") ? httpsRequest : httpRequest;
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = transport(url, { ...connection, ...options }, resolve);
    request.on("error", reject);
    request.end(body);
  });
}

export async function signedRegistryRequest(registryOrigin: string, route: ReadRoute | "patterns" | "forget-patterns", input: unknown, key: Buffer | string, signal?: AbortSignal) {
  // Only a category-free deletion may use the signer's original destination after opt-out.
  if (!validOrigin(registryOrigin)) throw Error("SITE_DESTINATION_CHANGED");
  if (route === "forget-patterns") {
    if (!validPatternBatch(input, Date.now(), true)) throw Error("SITE_INVALID_WITHDRAWAL");
  } else if (registryOrigin !== configuredRegistryOrigin()) throw Error("SITE_DESTINATION_CHANGED");
  let communityReview = false;
  if (route === "community" || route === "community-publish") {
    const request = z.object({ site: communitySite, v: z.unknown().optional() }).safeParse(input);
    if (!request.success) throw Error("SITE_PRIVATE_HOST");
    communityReview = request.data.v === 2;
  }
  const pub = createPublicKey(key).export({ format: "jwk" });
  const owner = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(pub.x!, "base64url"),
    Buffer.from(pub.y!, "base64url"),
  ]).toString("base64");
  const stamp = String(Date.now()),
    nonce = randomUUID(),
    resource = "/v1/" + route,
    body = JSON.stringify(input);
  const proof = sign("sha256", Buffer.from([registryOrigin, resource, stamp, nonce, body].join("\n")), {
    key,
    dsaEncoding: "ieee-p1363",
  }).toString("base64");
  const response = await openRegistryResponse(registryOrigin + resource, {
    method: "POST",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
    headers: {
      "Content-Type": "application/json",
      "X-Proof": proof,
      "X-Time": stamp,
      "X-Install": owner,
      "X-Nonce": nonce,
      ...(communityReview && { "X-Site-Review": "1" }),
    },
  }, body);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 8192) {
      response.destroy();
      throw Error("SITE_RESPONSE_TOO_LARGE");
    }
    chunks.push(bytes);
  }
  const bodyText = Buffer.concat(chunks).toString("utf8");
  if (response.statusCode !== 200) {
    let code = "SITE_REGISTRY_UNAVAILABLE";
    try {
      const parsed = z.object({ error: z.string().regex(/^SITE_[A-Z0-9_]{1,64}$/) }).safeParse(JSON.parse(bodyText));
      if (parsed.success) code = parsed.data.error;
    } catch { /* Older deployments can return plain text for a missing route. */ }
    const seconds = Number(response.headers["retry-after"]);
    const retryAt = code === "SITE_PROVIDER_THROTTLED" && response.statusCode === 429 &&
      Number.isInteger(seconds) && seconds > 0 && seconds <= 86400 ? Date.now() + seconds * 1000 : undefined;
    throw Object.assign(new Error(retryAt ? `${code}. Retry after ${new Date(retryAt).toISOString()}` : code), {
      code,
      retryAt,
      status: response.statusCode,
      retryAfter: response.headers["retry-after"],
    });
  }
  return JSON.parse(bodyText) as unknown;
}
