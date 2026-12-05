import { expect, test } from "bun:test";
import { reserve, validatePricing } from "../../scripts/benchmark-cost-guard.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

test("benchmark reserves every request, including failed requests, up to the limit", () => {
  let total = 0;
  for (let i = 0; i < 25; i++) total = reserve(total)!;
  expect(total).toBe(5);
  expect(reserve(total)).toBeNull();
  expect(reserve(NaN)).toBeNull();
});

test("benchmark rejects missing, more expensive, or unbounded model pricing", () => {
  const row = { id: "model", context_length: 1_050_000, pricing: { prompt: "0.0000001", completion: "0" } };
  expect(() => validatePricing([row], ["model"])).not.toThrow();
  expect(() => validatePricing([], ["model"])).toThrow();
  expect(() => validatePricing([{ ...row, context_length: 1_050_001 }], ["model"])).toThrow();
  expect(() => validatePricing([{ ...row, pricing: { ...row.pricing, prompt: "0.000001" } }], ["model"])).toThrow();
  expect(() => validatePricing([{ ...row, pricing: { ...row.pricing, completion: "1" } }], ["model"])).toThrow();
});

test("production benchmark rejects Bun before creating a browser fixture", () => {
  const result = spawnSync("bun", ["scripts/benchmark-production-flow.js", "unused-report.json", "1"], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Run this benchmark with Node, not Bun/);
  assert.doesNotMatch(result.stderr, /Starting disposable browser and host/);
});
