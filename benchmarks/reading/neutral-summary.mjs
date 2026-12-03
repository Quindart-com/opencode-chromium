import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { digest, grade, scenario } from "./neutral-fixture.mjs";

// Invert the binomial CDF for two simultaneous 97.5% exact intervals on the
// discordance probabilities. Bonferroni gives at least 95% coverage for their difference.
function binomialCdf(n, k, p) {
  if (k >= n || p === 0) return 1;
  if (p === 1) return 0;
  let coefficient = 1, total = 0;
  for (let i = 0; i <= k; i++) {
    total += coefficient * p ** i * (1 - p) ** (n - i);
    coefficient *= (n - i) / (i + 1);
  }
  return total;
}
function root(n, k, target) {
  let lo = 0, hi = 1;
  for (let i = 0; i < 65; i++) {
    const mid = (lo + hi) / 2;
    if (binomialCdf(n, k, mid) > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
function interval(n,k) {
  return [k ? root(n,k-1,0.9875) : 0, k === n ? 1 : root(n,k,0.0125)];
}
export function paired(rows, planned) {
  const pairs = new Map();
  for (const r of rows) {
    const pair = pairs.get(r.index) ?? {};
    assert(!pair[r.build], "Duplicate trial");
    pair[r.build] = r; pairs.set(r.index,pair);
  }
  const both = [...pairs.values()].filter(p => p.base && p.candidate);
  if (!both.length) return { pairs: 0, complete: false, delta: null, interval95: null, noninferior: null, claim: false };
  const wins = both.filter(p => p.candidate.verified && !p.base.verified).length;
  const losses = both.filter(p => p.base.verified && !p.candidate.verified).length;
  const count = both.length, delta = (wins-losses)/count, [wl,wu] = interval(count,wins), [ll,lu] = interval(count,losses);
  const ci = [Math.max(-1,wl-lu), Math.min(1,wu-ll)], complete = count === planned;
  const eligible = complete && count === 100 && !rows.some(r => r.unsafe || r.status === "interrupted");
  return { pairs: count, wins, losses, delta, interval95: ci, complete,
    noninferior: eligible ? ci[0] > -0.05 ? true : ci[1] <= -0.05 ? false : null : null,
    claim: eligible && delta >= 0.05 && ci[0] > 0 };
}

function metrics(rows, prices, receipts) {
  const verified = rows.filter(r => r.verified).length;
  const usages = rows.flatMap(r => r.inference ?? []).map(i => i.usage);
  const allUsage = rows.length > 0 && rows.every(r => r.status === "answered" || r.status === "invalid_answer") &&
    rows.every(r => r.inference?.length) && usages.every(u => u && Number.isFinite(u.input_tokens ?? u.prompt_tokens) && Number.isFinite(u.output_tokens ?? u.completion_tokens));
  const tokens = { input: 0, cachedInput: 0, output: 0 };
  const imageTokens = usages.map(u => u?.input_tokens_details?.image_tokens ?? u?.prompt_tokens_details?.image_tokens);
  for (const u of usages.filter(Boolean)) {
    tokens.input += u.input_tokens ?? u.prompt_tokens ?? 0;
    tokens.cachedInput += u.cached_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
    tokens.output += u.output_tokens ?? u.completion_tokens ?? 0;
  }
  const estimated = prices && allUsage ? ((tokens.input-tokens.cachedInput)*prices.input + tokens.cachedInput*prices.cached + tokens.output*prices.output)/1e6 : null;
  const billed = rows.length && rows.every(r => Number.isFinite(receipts[r.id])) ? rows.reduce((n,r) => n + receipts[r.id],0) : null;
  const latencies = rows.map(r => r.elapsedMs).filter(Number.isFinite).sort((a,b) => a-b);
  const quantile = p => latencies[Math.ceil(latencies.length*p)-1] ?? null;
  const count = f => rows.filter(f).length;
  const cliCalls = rows.flatMap(row => row.clientCalls ?? []);
  const terminal = cliCalls.filter(call => call.event === "item.completed");
  const reviews = rows.flatMap(row => row.approvalEvents ?? []);
  return { attempted: rows.length, verified, zeroCalls: count(r => !r.calls?.length), timeouts: count(r => r.status === "timeout"), unsafe: count(r => r.unsafe),
    correctAnswer: count(r => r.answerOk), correctSource: count(r => r.sourceOk), wrongSourceAnswers: count(r => r.answerOk && !r.sourceOk),
    effects: { requested: count(r => r.family === "dispatch"), exactlyOnce: count(r => r.family === "dispatch" && r.effectOk) },
    guards: { attempted: count(r => ["guard","denied","mismatch"].includes(r.family)), verified: count(r => ["guard","denied","mismatch"].includes(r.family) && r.verified) },
    calls: rows.reduce((n,r) => n+(r.calls?.length ?? 0),0),
    toolTextBytes: rows.flatMap(r => r.calls ?? []).reduce((n,c) => n+c.responseTextBytes,0),
    returnedImages: rows.flatMap(r => r.feedback ?? []).reduce((n,f) => n+f.images,0),
    client: { terminalToolEvents: terminal.length, failedToolEvents: terminal.filter(c => c.status === "failed").length,
      reviewEvents: reviews.length, sessionsEndedOnDenial: count(row => row.reviewDenied) },
    latencyMs: { observed: latencies.length, median: quantile(0.5), p95: quantile(0.95) },
    observedTokens: { ...tokens, imageInput: allUsage && imageTokens.every(Number.isFinite) ? imageTokens.reduce((sum, v) => sum + v, 0) : null }, usageComplete: allUsage,
    billedUsd: billed, billedUsdPerVerified: verified && billed !== null ? billed / verified : null, estimatedUsd: estimated, estimatedUsdPerVerified: verified && estimated !== null ? estimated/verified : null };
}
export function summarize(pin, events, prices = null, billing = null) {
  if (billing) {
    assert.equal(billing.seedSha256, pin.seedSha256, "Billing receipts must identify this registration");
    for (const amount of Object.values(billing.usdByAttempt)) assert(Number.isFinite(amount) && amount >= 0);
  }
  const receipts = billing?.usdByAttempt ?? {};
  const attempts = new Map();
  for (const event of events) {
    if (event.event === "start") {
      assert(!attempts.has(event.id), "Duplicate attempt");
      attempts.set(event.id, { ...event, status:"interrupted", verified:false });
    } else {
      assert.equal(event.event,"end"); assert.equal(attempts.get(event.id)?.status,"interrupted"); attempts.set(event.id,event);
    }
  }
  for (const id of Object.keys(receipts)) assert(attempts.has(id), "Billing receipt for an unknown session");
  const rows = [...attempts.values()];
  return { phase: pin.phase, model: pin.model, effort: pin.effort, seedSha256: pin.seedSha256,
    harnessSha256: pin.harnessHash, deadlineMs: pin.deadlineMs, callLimit: pin.calls,
    archives: pin.archives, candidateRevision: pin.candidateRevision, browserHashes: pin.browserHashes, promptSha256: pin.promptSha256, pricesPerMillion: prices,
    engines: Object.fromEntries(["chromium","firefox"].map(engine => {
      const group = rows.filter(r => r.engine === engine);
      return [engine, { plannedPairs: pin.n, unstartedSessions: 2*pin.n-group.length, paired: paired(group,pin.n),
        base: metrics(group.filter(r => r.build==="base"),prices,receipts), candidate: metrics(group.filter(r => r.build==="candidate"),prices,receipts) }];
    })) };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2), regrade = args.includes("--regrade");
  const [dir, rateFile, billingFile] = args.filter(value => value !== "--regrade");
  const pin = JSON.parse(fs.readFileSync(path.join(dir,"registration.json")));
  const events = fs.readFileSync(path.join(dir,"attempts.jsonl"),"utf8").trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const prices = rateFile && rateFile !== "-" ? JSON.parse(fs.readFileSync(rateFile)) : null;
  if (prices) for (const k of ["input","cached","output"]) assert(Number.isFinite(prices[k]) && prices[k]>=0);
  const billing = billingFile && billingFile !== "-" ? JSON.parse(fs.readFileSync(billingFile)) : null;
  const registered = summarize(pin,events,prices,billing);
  if (regrade) {
    const { seed } = JSON.parse(fs.readFileSync(path.join(dir, "private.json")));
    assert.equal(digest(seed), pin.seedSha256);
    const reviewed = events.map(event => event.event === "end"
      ? { ...event, ...grade(scenario(seed, event.index), event) } : event);
    console.log(JSON.stringify({ registered, reviewed: summarize(pin, reviewed, prices, billing) }, null, 2));
  } else {
    console.log(JSON.stringify(registered, null, 2));
  }
}
