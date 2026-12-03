import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root=fileURLToPath(new URL("../../",import.meta.url));
const files=[
  "benchmarks/reading/neutral-run.mjs","benchmarks/reading/neutral-fixture.mjs",
  "benchmarks/reading/neutral-browser.mjs","benchmarks/reading/neutral-codex.mjs",
  "benchmarks/reading/neutral-operator.mjs","benchmarks/reading/neutral-journal.mjs",
  "benchmarks/reading/neutral-package.mjs","benchmarks/reading/neutral-summary.mjs",
  "benchmarks/reading/neutral-harness.mjs","benchmarks/reading/neutral-action-control.mjs",
  "benchmarks/browser/browser.mjs","benchmarks/browser/transport.mjs","benchmarks/browser/catalog.mjs",
  "benchmarks/browser/adapters.mjs","bun.lock",
];
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
export function harnessIdentity() {
  const source=Object.fromEntries(files.map(name=>[name,sha(fs.readFileSync(path.join(root,name)))]));
  const resolve=createRequire(import.meta.url);
  const packages=Object.fromEntries(["playwright","playwright-core","web-ext"].map(name=>{
    const pkg=resolve.resolve.paths(name).map(folder=>path.join(folder,name,"package.json")).find(p=>fs.existsSync(p));
    return [name,JSON.parse(fs.readFileSync(pkg)).version];
  }));
  const environment={node:process.version,nodeSha256:sha(fs.readFileSync(process.execPath)),platform:process.platform,arch:process.arch,packages};
  return {source,environment,sha256:sha(JSON.stringify({source,environment}))};
}
export function archiveHarness(dir) {
  for(const member of files){
    const dest=path.join(dir,member);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(path.join(root,member),dest,fs.constants.COPYFILE_EXCL);
  }
}
export function verifyHarness(pin,current) {
  assert.deepEqual(pin,current,"The measured harness or its execution environment changed");
}
