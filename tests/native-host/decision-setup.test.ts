import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { saveAndTestProvider } from "../../native-host/src/decisions/connection.ts";
import { configureProvider, credentialPath, providerKey, providerStatus, storeProviderKey } from "../../native-host/src/decisions/settings.ts";
import { decisionUsage, recordDecision } from "../../native-host/src/decisions/usage.ts";
import { selectRecipe } from "../../native-host/src/decisions/recipes.ts";
import { decide } from "../../native-host/src/decisions/index.ts";

const settings = { provider: "jev" as const, route: "openrouter" as const, shareText: true, shareImages: false, keyEnv: "SYNTHETIC_DECISION_KEY" };
let root: string;
const original = process.env.AGENT_BROWSER_PROVIDER_DIR;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "decision-setup-")); process.env.AGENT_BROWSER_PROVIDER_DIR = root; });
afterEach(() => { process.env.AGENT_BROWSER_PROVIDER_DIR = original; if (original === undefined) delete process.env.AGENT_BROWSER_PROVIDER_DIR; fs.rmSync(root, { recursive: true, force: true }); });
const secret = `fixture-${randomUUID()}`;
const answer = (id = "ready") => new Response(JSON.stringify({ model: "typesafe/jev-1.13-20260917",
  answers: { decision: { type: "choice", choice: id, confidence: 0.99, probabilities: { [id]: 0.99, __abstain: 0.01 } } },
  usage: { input_tokens: 22, output_tokens: 0, cost: 0.000001 } }));

test("pasted key verifies auth and decision, saves privately, never echoes key", async () => {
  const calls: string[] = [];
  const fetcher = (async (url, init) => {
    calls.push(String(url)); expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${secret}`);
    return calls.length === 1 ? new Response("{}") : answer();
  }) as typeof fetch;
  const result = await saveAndTestProvider({ settings, apiKey: ` ${secret} ` }, fetcher);
  expect(result.ok).toBe(true); expect(result.settings?.ready).toBe(true);
  expect(calls).toEqual(["https://openrouter.ai/api/v1/key", "https://openrouter.ai/api/alpha/decisions"]);
  expect(providerKey(settings)).toBe(secret);
  expect(JSON.stringify(result) + JSON.stringify(providerStatus()) + fs.readFileSync(path.join(root, "usage.jsonl"), "utf8")).not.toContain(secret);
  if (process.platform === "win32") expect(fs.readFileSync(credentialPath(), "utf8")).not.toContain(secret);
  else expect(fs.statSync(credentialPath()).mode & 0o777).toBe(0o600);
  expect(decisionUsage().tests).toBe(1);
}, 15000);

test("rejected key makes no billable call and preserves previous key and settings", async () => {
  configureProvider({ provider: "off" });
  storeProviderKey("openrouter", secret);
  let calls = 0;
  const result = await saveAndTestProvider({ settings, apiKey: `invalid-${randomUUID()}` }, (async () => { calls++; return new Response(secret, { status: 401 }); }) as typeof fetch);
  expect(result.ok).toBe(false); expect(result.message).toContain("API key rejected"); expect(calls).toBe(1);
  expect(providerStatus().provider).toBe("off"); expect(providerKey(settings)).toBe(secret);
  expect(JSON.stringify(result)).not.toContain(secret);
}, 15000);

test("credits or model failure never retries or commits new settings", async () => {
  let calls = 0;
  const result = await saveAndTestProvider({ settings, apiKey: secret }, (async () => {
    calls++; return calls === 1 ? new Response("{}") : new Response("private provider message", { status: 402 });
  }) as typeof fetch);
  expect(result.ok).toBe(false); expect(result.message).toContain("credits"); expect(calls).toBe(2);
  expect(providerStatus().provider).toBe("off"); expect(fs.existsSync(credentialPath())).toBe(false);
});

test("direct OpenAI verifies and stores a separate key without replacing OpenRouter", async () => {
  storeProviderKey("openrouter", secret);
  const directKey = `direct-${randomUUID()}`;
  const direct = { provider: "openai-decisions" as const, route: "openai" as const, shareText: true, shareImages: false, keyEnv: "OPENAI_API_KEY" };
  let calls = 0;
  const result = await saveAndTestProvider({ settings: direct, apiKey: directKey }, (async (url) => {
    calls++; expect(String(url)).toBe("https://api.openai.com/v1/decisions");
    return Response.json({ model: "gpt-6-luna", answers: [{ type: "choice", name: "decision", choice: "ready", confidence: 0.99, probabilities: [{ value: "ready", probability: 0.99 }, { value: "__abstain", probability: 0.01 }] }], usage: { input_tokens: 10, output_tokens: 0 } });
  }) as typeof fetch);
  expect(result.ok).toBe(true); expect(calls).toBe(1);
  expect(providerKey(direct)).toBe(directKey); expect(providerKey(settings)).toBe(secret);
  expect(providerStatus()).toMatchObject({ route: "openai", model: "gpt-6-luna", ready: true });
  expect(providerStatus().credentialRoutes).toContain("openai");
  expect(providerStatus().credentialRoutes).toContain("openrouter");
}, 15000);

test("OpenAI 429 distinguishes exhausted credits from rate limits without exposing response text", async () => {
  const direct = { provider: "openai-decisions" as const, route: "openai" as const, shareText: true, shareImages: false, keyEnv: "OPENAI_API_KEY" };
  for (const [code, expected] of [["credit_balance_exhausted", "credits"], ["insufficient_quota", "credits"], ["rate_limit_exceeded", "rate limit"]] as const) {
    let calls = 0;
    const result = await saveAndTestProvider({ settings: direct, apiKey: secret }, (async () => {
      calls++; return Response.json({ error: { code, message: secret } }, { status: 429 });
    }) as typeof fetch);
    expect(result.ok).toBe(false); expect(result.message).toContain(expected);
    expect(JSON.stringify(result)).not.toContain(secret); expect(calls).toBe(1);
    expect(providerStatus().provider).toBe("off");
  }
});

test("usage keeps known costs separate from missing costs and includes abstentions", () => {
  recordDecision({ status: "selected", elapsedMs: 100, usage: { input_tokens: 10, output_tokens: 0, cost: 0.00002 } }, "rank");
  recordDecision({ status: "abstained", elapsedMs: 300 }, "select");
  expect(decisionUsage()).toMatchObject({ calls: 2, selected: 1, abstained: 1, inputTokens: 10, costReportedCalls: 1, usageReportedCalls: 1, averageMs: 200 });
});

test("image decisions can finish beyond the text deadline without widening subsequent text calls", async () => {
  const previousFetch = globalThis.fetch;
  const previousKey = process.env.SYNTHETIC_DECISION_KEY;
  configureProvider({ provider: "openai-decisions", route: "openai", shareText: true, shareImages: true, keyEnv: "SYNTHETIC_DECISION_KEY" });
  process.env.SYNTHETIC_DECISION_KEY = secret;
  let signalSent: () => void;
  let aborted = 0;
  jest.useFakeTimers();
  globalThis.fetch = (async (_url, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(Response.json({ model: "gpt-6-luna", answers: [{ type: "choice", name: "decision", choice: "ready", confidence: 0.99,
      probabilities: [{ value: "ready", probability: 0.99 }, { value: "__abstain", probability: 0.01 }] }], usage: { input_tokens: 10, output_tokens: 0 } })), 3300);
    init?.signal?.addEventListener("abort", () => { aborted++; clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
    signalSent();
  })) as typeof fetch;
  const request = { purpose: "verify" as const, context: "Synthetic readiness test", instructions: "Select ready", candidates: [{ id: "ready", description: "Ready button" }] };
  async function finish(input: Parameters<typeof decide>[0]) {
    const sent = new Promise<void>(resolve => { signalSent = resolve; });
    const result = decide(input);
    await Promise.race([sent, result]);
    jest.advanceTimersByTime(3300);
    return result;
  }
  try {
    expect(await finish({ ...request, image: "data:image/png;base64,AA==" })).toMatchObject({ status: "selected", candidateId: "ready" });
    expect(aborted).toBe(0);
    expect(await finish(request)).toMatchObject({ status: "abstained", reason: "timeout" });
    expect(aborted).toBe(1);
  } finally {
    jest.useRealTimers();
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.SYNTHETIC_DECISION_KEY;
    else process.env.SYNTHETIC_DECISION_KEY = previousKey;
  }
});

test("recipe decisions resolve finite IDs and reject stale or uncertain recipes", async () => {
  configureProvider(settings); process.env.SYNTHETIC_DECISION_KEY = secret;
  try {
    const recipe = { id: 7, signature: "Open settings", steps: [{ action: "click" }], failed_count: 0 };
    const valid = async () => ({ status: "selected" as const, candidateId: "7", confidence: 0.99, elapsedMs: 1 });
    // Each intent is distinct because an identical repeated decision is now
    // served from the decision cache instead of being billed again.
    expect((await selectRecipe("Open settings", () => [recipe], valid))?.match?.id).toBe(7);
    expect((await selectRecipe("Open settings now", () => [recipe], async () => ({ ...await valid(), candidateId: "999" })))?.match).toBe(null);
    expect((await selectRecipe("Open the settings", () => [recipe], async () => ({ ...await valid(), confidence: 0.9 })))?.match).toBe(null);
    let reads = 0;
    expect((await selectRecipe("Open settings dialog", () => ++reads === 1 ? [recipe] : [], valid))?.match).toBe(null);
  } finally { delete process.env.SYNTHETIC_DECISION_KEY; }
});

test("providerStatus reports a stored credential without decrypting it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-status-"));
  const previous = process.env.AGENT_BROWSER_PROVIDER_DIR;
  process.env.AGENT_BROWSER_PROVIDER_DIR = root;
  try {
    configureProvider({ provider: "jev", route: "typesafe", shareText: true });
    fs.writeFileSync(credentialPath(), JSON.stringify({ typesafe: "dpapi:not-decryptable" }));
    const status = providerStatus();
    expect(status.credentialConfigured).toBe(true);
    expect(status.credentialRoutes).toContain("typesafe");
  } finally {
    if (previous === undefined) delete process.env.AGENT_BROWSER_PROVIDER_DIR; else process.env.AGENT_BROWSER_PROVIDER_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
