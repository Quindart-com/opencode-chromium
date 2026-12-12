// Local release check. Run after bun run pack. Uses a fresh identity and
// public examples only. Never requests generation or submits usage reports.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSiteOperations } from "../dist/browser/site-operations.js";
import { communityCatalog } from "../dist/site-registry/community.js";
import { catalogManifest, publicCatalogResource } from "../dist/site-registry/catalog.js";
import { configureSite, registryRequest } from "../dist/site-registry/client.js";
import { publicPackages } from "../dist/site-registry/package-read.js";

const examples = ["https://news.ycombinator.com/item?id=8863", "https://jsonplaceholder.typicode.com/posts/3",
  "https://github.com/octocat/Hello-World"].map(url => new URL(url));
const only = process.argv[3];
if (process.argv[2] !== "--production" || only && only !== "npm" && !examples.some(url => url.hostname === only))
  throw Error("Usage: node scripts/check-site-reads.mjs --production [npm|news.ycombinator.com|jsonplaceholder.typicode.com|github.com]");

const root = mkdtempSync(join(tmpdir(), "site-reads-"));
process.env.OPENCODE_BROWSER_RUNTIME_DIR = root;
delete process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN;
const profile = "release-check";
function read(url, task) {
  const ops = createSiteOperations(async () => ({ url, profile, incognito: false }));
  return ops.browser_site_read.execute({ tabId: 1, task }, { sessionId: "check" }).then(JSON.parse);
}
async function check(name, run) {
  try { await run(); console.log("PASS", name); }
  catch (error) { console.error("FAIL", name, error.message); process.exitCode = 1; }
}
try {
  configureSite(profile, true, true);
  if (!only) await check("community catalog", async () => {
    const site = "example.org";
    const data = communityCatalog.parse(await registryRequest(profile, "community", { v: 1, site }));
    assert.equal(data.site, site);
    assert.equal(Boolean(data.fields), data.revision > 0);
  });
  if (!only || only === "npm") {
    for (const name of publicPackages) for (const field of ["version", "license"]) {
      await check(`${name} ${field}`, async () => {
        const { data } = await read("https://www.npmjs.com/package/" + name, field);
        assert.equal(data.name, name);
        assert.ok(typeof data[field] === "string" && data[field].length);
      });
    }
  }
  for (const url of examples) {
    const site = url.hostname;
    if (only && only !== site) continue;
    await check(site, async () => {
      const manifest = catalogManifest.parse(await registryRequest(profile, "catalog-site", { v: 2, site }));
      assert.equal(manifest.site, site);
      const operation = manifest.operations.find(entry => publicCatalogResource(url, entry.route));
      assert.ok(operation?.aliases.length, "Missing public operation");
      const { data } = await read(url.href, operation.aliases[0]);
      assert.deepEqual(Object.keys(data).sort(), operation.fields.map(field => field.name).sort());
    });
  }
  configureSite(profile, false);
  await assert.rejects(read("https://www.npmjs.com/package/react", "version"), /SITE_REGISTRY_DISABLED/);
} finally {
  rmSync(root, { recursive: true, force: true });
}
