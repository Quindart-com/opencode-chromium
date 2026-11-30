import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { scenario, fixtureSite } from "./neutral-fixture.mjs";
import { startArm } from "./neutral-browser.mjs";
import { resourceTrial } from "./neutral-resources.mjs";

const { values } = parseArgs({ options: Object.fromEntries(["base", "candidate", "chromium", "firefox", "out", "rounds", "workload"].map(k => [k, { type: "string" }])) });
const workload = values.workload ?? "screenshot";
if (!["read", "screenshot"].includes(workload)) throw Error("Unknown workload");
const rounds = Number(values.rounds ?? 1);
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 30) throw Error("Expected 1–30 rounds");
const file = path.resolve(values.out);
fs.writeFileSync(file, "[]\n", { flag: "wx" });
const rows = [];
const site = await fixtureSite();
try {
  for (let round = 0; round < rounds; round++) {
    for (const [i, engine] of ["chromium", "firefox"].entries()) {
      for (const build of (round + i) % 2 ? ["candidate", "base"] : ["base", "candidate"]) {
        const row = { round, engine, build, workload };
        let arm;
        try {
          arm = await startArm({ root: path.resolve(values[build]), engine, executable: values[engine], origin: site.origin });
          row.identity = arm.identity;
          row.sample = await resourceTrial(arm, values[engine], site, scenario("fixed-resource-workload-v1", 0), workload);
        } catch (error) { row.error = String(error.cause?.message ?? error.message).slice(0, 500); }
        finally {
          try { await arm?.close(); } catch (error) { row.cleanupError = error.message; }
          rows.push(row);
          fs.writeFileSync(file, JSON.stringify(rows, null, 2) + "\n");
          console.log(engine, build, round, row.error ?? (row.sample?.workloadVerified ? "verified" : "workload failed"));
        }
      }
    }
  }
} finally { await site.close(); }
if (rows.some(r => !r.sample?.workloadVerified || r.cleanupError)) process.exitCode = 1;
