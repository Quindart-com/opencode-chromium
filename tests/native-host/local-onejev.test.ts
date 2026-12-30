import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PNG } from "pngjs";
import { decisionChoice, decisionFamilyLabel, decisionImageCapable, decisionModelMatches, decisionServiceLabel, isLocalDecisionRoute, legacyDecisionIdentity } from "../../src/shared/decision-catalog.ts";
import { saveAndTestProvider } from "../../native-host/src/decisions/connection.ts";
import { decideLocalOneJev, LOCAL_ONEJEV_MODEL_ID, localOneJevPrompt, localOneJevProbabilityThreshold, verifyLocalOneJev } from "../../native-host/src/decisions/local-onejev.ts";
import { localOneJevRuntimeInfo, onejevLocalRuntime } from "../../native-host/src/decisions/local-onejev-runtime.ts";
import { configureProvider, providerKey, providerSettingsSchema, providerStatus } from "../../native-host/src/decisions/settings.ts";
import { decisionUsage, recordDecision } from "../../native-host/src/decisions/usage.ts";
import { decisionBudget } from "../../native-host/src/decisions/budget.ts";
import { decisionSearch } from "../../native-host/src/decisions/search.ts";
import { imageRequestAvailable, reserveImageRequest } from "../../native-host/src/decisions/image-budget.ts";

let root: string;
const saved: Record<string, string | undefined> = {};
const managed = ["AGENT_BROWSER_PROVIDER_DIR", "ONEJEV_MODEL_DIR", "ONEJEV_PYTHON", "ONEJEV_RUNTIME_DIR", "OPENCODE_BROWSER_SEMANTIC_DIR", "AGENT_BROWSER_SEMANTIC_DIR"];
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-onejev-"));
  for (const key of managed) saved[key] = process.env[key];
  process.env.AGENT_BROWSER_PROVIDER_DIR = root;
});
afterEach(() => {
  for (const key of managed) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});
function fakeRuntime(folder: string) {
  const model = path.join(folder, "model");
  fs.mkdirSync(model, { recursive: true });
  fs.writeFileSync(path.join(model, "model.safetensors"), "");
  fs.writeFileSync(path.join(model, "config.json"), "{}");
  const python = path.join(folder, "python.exe");
  fs.writeFileSync(python, "");
  process.env.ONEJEV_MODEL_DIR = model;
  process.env.ONEJEV_PYTHON = python;
}
const localSettings = { provider: "onejev-local" as const, route: "local" as const, shareText: true, shareImages: false, keyEnv: "OPENROUTER_API_KEY" };

test("catalog describes local OneJev as multimodal without a cloud service", () => {
  const choice = decisionChoice({ provider: "onejev-local", route: "local" });
  expect(choice).toMatchObject({ id: "onejev-local", model: LOCAL_ONEJEV_MODEL_ID, imageModel: LOCAL_ONEJEV_MODEL_ID });
  expect(decisionFamilyLabel("onejev-local")).toBe("OneJev");
  expect(decisionServiceLabel("local")).toBe("Local (this computer)");
  expect(isLocalDecisionRoute("local")).toBe(true);
  expect(isLocalDecisionRoute("openrouter")).toBe(false);
  expect(decisionImageCapable("local", LOCAL_ONEJEV_MODEL_ID)).toBe(true);
  expect(decisionModelMatches(LOCAL_ONEJEV_MODEL_ID, LOCAL_ONEJEV_MODEL_ID, "local")).toBe(true);
  expect(legacyDecisionIdentity(LOCAL_ONEJEV_MODEL_ID)).toEqual({ route: "local", provider: "onejev-local" });
});

test("local settings validate pairs and report readiness from the local runtime", () => {
  expect(providerSettingsSchema.parse({ provider: "onejev-local", route: "local" })).toMatchObject({ provider: "onejev-local", route: "local" });
  expect(() => configureProvider({ provider: "onejev-local", route: "openrouter" })).toThrow("Invalid provider and route");
  expect(() => configureProvider({ provider: "jev", route: "local" })).toThrow("Invalid provider and route");
  fakeRuntime(root);
  configureProvider({ ...localSettings, shareText: false });
  expect(providerStatus()).toMatchObject({ ready: false, reason: "text_sharing_not_enabled", local: { available: true } });
  configureProvider(localSettings);
  const status = providerStatus();
  expect(status).toMatchObject({ ready: true, model: LOCAL_ONEJEV_MODEL_ID, imageModel: LOCAL_ONEJEV_MODEL_ID, credentialConfigured: false });
  expect(status.local).toMatchObject({ available: true, threads: expect.any(Number) });
  expect(providerKey(localSettings)).toBeUndefined();
  expect(fs.existsSync(path.join(root, "credentials.json"))).toBe(false);
});

test("unified OpenCodeBrowser model cache and runtime paths need no app-specific fallbacks", () => {
  const semantic = path.join(root, "semantic");
  const model = path.join(semantic, "models", "OmniJev", "OneJev1.6-0.8B");
  fs.mkdirSync(model, { recursive: true });
  fs.writeFileSync(path.join(model, "model.safetensors"), "");
  fs.writeFileSync(path.join(model, "config.json"), "{}");
  const runtime = path.join(root, "onejev", "venv", process.platform === "win32" ? "Scripts" : "bin");
  fs.mkdirSync(runtime, { recursive: true });
  const python = path.join(runtime, process.platform === "win32" ? "python.exe" : "python");
  fs.writeFileSync(python, "");
  process.env.OPENCODE_BROWSER_SEMANTIC_DIR = semantic;
  process.env.ONEJEV_RUNTIME_DIR = path.join(root, "onejev");
  delete process.env.ONEJEV_MODEL_DIR;
  delete process.env.ONEJEV_PYTHON;
  expect(localOneJevRuntimeInfo()).toMatchObject({ available: true, modelDir: model, python });
});

test("missing local runtime is unavailable without touching cloud settings", async () => {
  process.env.ONEJEV_MODEL_DIR = path.join(root, "missing-model");
  process.env.ONEJEV_PYTHON = path.join(root, "missing-python.exe");
  expect(localOneJevRuntimeInfo()).toMatchObject({ available: false });
  configureProvider(localSettings);
  expect(providerStatus()).toMatchObject({ ready: false, reason: "local_runtime_missing", local: { available: false } });
  const outcome = await saveAndTestProvider({ settings: localSettings });
  expect(outcome.ok).toBe(false);
  expect(outcome.message).toContain("not found");
  expect(providerStatus().local?.available).toBe(false);
  const verify = await verifyLocalOneJev(1000);
  expect(verify.ok).toBe(false);
  expect(verify.message).toContain("not found");
});

test("local prompt uses neutral option keys, purpose-specific abstain text, and image state", () => {
  const request = { purpose: "select" as const, context: "Invite a member", instructions: "Choose.",
    candidates: [{ id: "members-invite", description: "Invite button" }, { id: "danger-delete", description: "Delete button" }] };
  const text = localOneJevPrompt(request);
  expect(text.keys).toEqual(["c1", "c2"]);
  expect(text.criteria).toEqual({ c1: "Invite button", c2: "Delete button", none: "None of the controls matches the request." });
  expect(text.state).toEqual({ request: "Invite a member" });
  expect(text.toId.get("c1")).toBe("members-invite");
  const image = localOneJevPrompt({ ...request, purpose: "rank", image: "data:image/jpeg;base64,AA==" });
  expect(image.state).toEqual({ request: "Invite a member", screen: "<image:1>" });
  expect(image.criteria.none).toBe("None of the options is relevant to the request.");
  expect(localOneJevProbabilityThreshold(0.4, 11)).toBeCloseTo(0.4545, 3);
  expect(localOneJevProbabilityThreshold(0.3, 11)).toBeCloseTo(0.3636, 3);
});

test("local decisions map probabilities back to candidate IDs and apply modality thresholds", async () => {
  const original = onejevLocalRuntime.decide;
  const calls: Array<Record<string, unknown>> = [];
  try {
    onejevLocalRuntime.decide = (async (payload: Record<string, unknown>) => {
      calls.push(payload);
      return { choice: "c2", probabilities: { c1: 0.2, c2: 0.6, c3: 0.05, none: 0.15 }, confidence: 0.56, margin: 0.4, input_tokens: 42 };
    }) as typeof onejevLocalRuntime.decide;
    const request = { purpose: "rank" as const, context: "Find save", instructions: "Choose one.",
      candidates: [{ id: "alpha", description: "Alpha" }, { id: "beta", description: "Beta" }, { id: "gamma", description: "Gamma" }] };
    const result = await decideLocalOneJev(request, { timeoutMs: 1000 });
    expect(result).toMatchObject({ status: "selected", candidateId: "beta", model: LOCAL_ONEJEV_MODEL_ID,
      ranking: ["beta", "alpha", "gamma"], usage: { input_tokens: 42, output_tokens: 0, cost: 0 } });
    expect(calls[0]).toMatchObject({ criteria: { c1: "Alpha", c2: "Beta", c3: "Gamma", none: "None of the options is relevant to the request." }, state: { request: "Find save" } });
    expect(calls[0]).not.toHaveProperty("image");
    expect(Array.isArray(calls[0]!.thresholds)).toBe(true);

    onejevLocalRuntime.decide = (async (payload: Record<string, unknown>) => {
      calls.push(payload);
      return { choice: "c1", probabilities: { c1: 0.35, c2: 0.03, c3: 0.02, none: 0.6 }, confidence: 0.35, margin: 0.25, input_tokens: 50 };
    }) as typeof onejevLocalRuntime.decide;
    const imageRequest = { ...request, image: "data:image/jpeg;base64,AA==" };
    expect((await decideLocalOneJev(imageRequest, { timeoutMs: 1000 })).status).toBe("selected");
    expect(calls[calls.length - 1]).toMatchObject({ state: { request: "Find save", screen: "<image:1>" }, image: imageRequest.image });
    const textAgain = await decideLocalOneJev(request, { timeoutMs: 1000 });
    expect(textAgain).toMatchObject({ status: "abstained", reason: "insufficient_confidence" });

    onejevLocalRuntime.decide = (async () => ({ choice: "none", probabilities: { c1: 0.1, c2: 0.1, c3: 0.1, none: 0.7 }, confidence: 0.6, margin: 0.6, input_tokens: 10 })) as typeof onejevLocalRuntime.decide;
    expect(await decideLocalOneJev(request, { timeoutMs: 1000 })).toMatchObject({ status: "abstained", reason: "insufficient_confidence" });
  } finally {
    onejevLocalRuntime.decide = original;
  }
});

test("local page decisions escalate to a free local screenshot even when the cloud image quota is exhausted", async () => {
  fakeRuntime(root);
  configureProvider({ ...localSettings, shareImages: true });
  const allow = spyOn(decisionBudget, "allow").mockReturnValue(true);
  const original = onejevLocalRuntime.decide;
  const calls: Array<Record<string, unknown>> = [];
  const image = `data:image/png;base64,${PNG.sync.write(new PNG({ width: 320, height: 280 })).toString("base64")}`;
  const units = [{ node_id: "a", name: "Apply", role: "button", score: 0.5, boundingBox: { x: 0, y: 0, width: 300, height: 200 } },
    { node_id: "b", name: "Apply", role: "button", score: 0.5, boundingBox: { x: 500, y: 0, width: 300, height: 200 } }];
  try {
    expect(reserveImageRequest()).toBe(true);
    expect(imageRequestAvailable()).toBe(false);
    onejevLocalRuntime.decide = (async (payload: Record<string, unknown>) => {
      calls.push(payload);
      if (!payload.image) {
        return { choice: "none", probabilities: { c1: 0.45, c2: 0.45, none: 0.1 }, confidence: 0.1, margin: 0, input_tokens: 80 };
      }
      return { choice: "c2", probabilities: { c1: 0.03, c2: 0.95, none: 0.02 }, confidence: 0.95, margin: 0.92, input_tokens: 120 };
    }) as typeof onejevLocalRuntime.decide;
    let captures = 0;
    const query = `green control ${randomUUID()}`;
    const result = await decisionSearch({ query, units, decisionState: JSON.stringify([1, "https://fixture.test/", 1000, 800, 0, 0, 1]), pageFingerprint: query, tabId: 7 },
      async () => ({ results: units }), async () => { captures++; return image; });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ state: { request: query } });
    expect(JSON.stringify(calls[0])).toContain("bounds1000(500,0,300,250)");
    expect(calls[1]).toMatchObject({ image, state: { request: query, screen: "<image:1>" } });
    expect(captures).toBe(1);
    expect(result?.decision).toMatchObject({ status: "selected", candidateId: "b", origin: "called" });
  } finally {
    onejevLocalRuntime.decide = original;
    allow.mockRestore();
  }
});

test("local usage keeps its own provider and free cost identity", () => {
  recordDecision({ status: "selected", elapsedMs: 120, model: LOCAL_ONEJEV_MODEL_ID, usage: { input_tokens: 200, output_tokens: 0, cost: 0 } }, "rank", false, { provider: "onejev-local", route: "local" });
  const usage = decisionUsage();
  expect(usage.providers.find(provider => provider.id === "local:onejev-local")).toMatchObject({ provider: "onejev-local", route: "local", calls: 1, inputTokens: 200, reportedCost: 0, costReportedCalls: 1 });
});
