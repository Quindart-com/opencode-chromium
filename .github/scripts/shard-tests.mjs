#!/usr/bin/env node
// Print a deterministic, size-balanced subset of Bun test files for one shard.
// Usage: node .github/scripts/shard-tests.mjs <shard> <total>
import fs from "node:fs";
import path from "node:path";

const shard = Number(process.argv[2]);
const total = Number(process.argv[3]);
if (!Number.isInteger(shard) || !Number.isInteger(total) || total < 1 || shard < 1 || shard > total) {
  throw new Error("usage: shard-tests.mjs <shard 1..total> <total>");
}

const files = [];
function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.test\.[cm]?[jt]sx?$/.test(entry.name)) files.push(full.replaceAll("\\", "/"));
  }
}
walk("tests");

// Known slow test files get an inflated weight so they do not pile up with a
// full shard of ordinary files. The npm metadata test deliberately waits 16s.
const weights = new Map([["tests/management/npm-metadata.test.ts", 5_000_000]]);

const weighted = files
  .map(file => ({ file: "./" + file, size: weights.get(file) ?? fs.statSync(file).size }))
  .sort((a, b) => b.size - a.size || a.file.localeCompare(b.file));
const buckets = Array.from({ length: total }, () => ({ files: [], load: 0 }));
for (const item of weighted) {
  let target = buckets[0];
  for (const bucket of buckets) if (bucket.load < target.load) target = bucket;
  target.files.push(item.file);
  target.load += item.size;
}

const selected = buckets[shard - 1].files.sort();
if (selected.length === 0) throw new Error(`test shard ${shard}/${total} is empty`);
process.stdout.write(selected.join("\n") + "\n");
