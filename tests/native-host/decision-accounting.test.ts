import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { usageReport } from "../../native-host/src/decisions/usage.ts";
import { legacyDecisionIdentity } from "../../src/shared/decision-catalog.ts";
import { providerModel, providerSettingsSchema } from "../../native-host/src/decisions/settings.ts";
import { JevProvider } from "../../native-host/src/decisions/provider.ts";

const now = Date.UTC(2026, 9, 29, 12);
const row = (at: number, extra: object = {}) => ({ at, purpose: "select", status: "selected", elapsedMs: 100,
  usage: { input_tokens: 10, output_tokens: 2 }, ...extra });
function fixture(run: (file: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decision-usage-"));
  try { run(path.join(dir, "usage.jsonl")); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
test("service history remains separated after switching; legacy records use model evidence or remain unattributed", () => fixture(file => {
  fs.writeFileSync(file, [
    row(now - 1, { provider: "openai-decisions", route: "openai", usage: { input_tokens: 50, output_tokens: 0 } }),
    row(now - 2, { model: "openai/gpt-6-luna-decisions" }), row(now - 3, { model: "typesafe/jev-1.13-20260917" }),
    row(now - 4, { model: "gpt-6-luna" }), row(now - 5), row(now - 6, { status: "abstained", provider: "openai-decisions", route: "openai", usage: undefined }),
  ].map(value => JSON.stringify(value)).join("\n") + "\n");
  const direct = usageReport(file, { provider: "openai:openai-decisions", period: "7d" }, now);
  expect(direct).toMatchObject({ calls: 3, inputTokens: 60, outputTokens: 2, abstained: 1 });
  expect(direct.providers.map(value => value.id)).toEqual(["openai:openai-decisions", "openrouter:jev", "openrouter:openai-decisions", "unattributed:unknown"]);
  expect(usageReport(file, { provider: "openrouter:openai-decisions" }, now)).toMatchObject({ calls: 1, inputTokens: 10 });
  expect(usageReport(file, { provider: "unattributed:unknown" }, now).calls).toBe(1);
}));
test("period boundaries, complete older history and incremental/partial appends are accurate", () => fixture(file => {
  const older = row(Date.UTC(2025, 4, 2), { provider: "jev", route: "typesafe" });
  const recent = row(now - 1000, { provider: "openai-decisions", route: "openai" });
  fs.writeFileSync(file, JSON.stringify(older) + "\n" + (JSON.stringify(recent) + "\n").repeat(16000));
  expect(fs.statSync(file).size).toBeGreaterThan(2000000);
  expect(usageReport(file, { period: "last-year" }, now)).toMatchObject({ calls: 1, inputTokens: 10 });
  const first = usageReport(file, { period: "7d" }, now);
  expect(first.calls).toBe(16000); expect(first.daily).toHaveLength(7);
  const appended = JSON.stringify(row(now - 500));
  fs.appendFileSync(file, appended.slice(0, 20));
  expect(usageReport(file, {}, now).calls).toBe(16001);
  fs.appendFileSync(file, appended.slice(20) + "\n");
  expect(usageReport(file, {}, now).calls).toBe(16002);
  fs.writeFileSync(file, JSON.stringify(older) + "\n");
  expect(usageReport(file, {}, now).calls).toBe(1);
}));
test("last week means the previous UTC Monday-to-Monday interval", () => fixture(file => {
  fs.writeFileSync(file, [row(Date.UTC(2026, 9, 18, 23, 59)), row(Date.UTC(2026, 9, 19)), row(Date.UTC(2026, 9, 25, 23, 59)), row(Date.UTC(2026, 9, 26))]
    .map(value => JSON.stringify(value)).join("\n") + "\n");
  const report = usageReport(file, { period: "last-week" }, now);
  expect(report.calls).toBe(2); expect(report.daily[0]!.date).toBe("2026-10-19"); expect(report.daily.at(-1)!.date).toBe("2026-10-25");
}));

test("legacy attribution uses known model evidence and leaves unfamiliar names unassigned", () => {
  expect(legacyDecisionIdentity("openai/gpt-6-luna-decisions-20261029")).toEqual({ route: "openrouter", provider: "openai-decisions" });
  expect(legacyDecisionIdentity("gpt-6-luna")).toEqual({ route: "openai", provider: "openai-decisions" });
  for (const model of ["gpt-other-luna", "typesafe/jev-unknown", "openai/gpt-6-luna-decisions-unknown", null]) expect(legacyDecisionIdentity(model)).toBeUndefined();
});

test("custom model selection stays at the fixed service endpoint and images require explicit capability selection", async () => {
  const settings = providerSettingsSchema.parse({ provider: "openai-decisions", route: "openai", textModel: "custom-text", imageModelOverride: "custom-image" });
  expect(providerModel(settings)).toBe("custom-text"); expect(providerModel(settings, true)).toBe("custom-image");
  const calls: string[] = [];
  const fetcher = (async (url, init) => {
    calls.push(String(url)); const request = JSON.parse(String(init?.body));
    return Response.json({ model: request.model, answers: [{ type: "choice", name: "decision", choice: "save", confidence: 0.99, probabilities: [{ value: "save", probability: 0.99 }, { value: "__abstain", probability: 0.01 }] }], usage: { input_tokens: 1, output_tokens: 0 } });
  }) as typeof fetch;
  const request = { purpose: "select" as const, context: "Synthetic custom model test", instructions: "Select save", candidates: [{ id: "save", description: "Save" }] };
  expect((await new JevProvider("synthetic", fetcher, "custom-text", 1500, "openai").decide(request)).candidateId).toBe("save");
  const image = { ...request, image: "data:image/png;base64,YQ==" };
  expect((await new JevProvider("synthetic", fetcher, "custom-image", 1500, "openai").decide(image)).status).toBe("abstained");
  expect(calls).toHaveLength(1);
  expect((await new JevProvider("synthetic", fetcher, "custom-image", 1500, "openai", () => true, true).decide(image)).candidateId).toBe("save");
  expect(calls).toEqual(["https://api.openai.com/v1/decisions", "https://api.openai.com/v1/decisions"]);
});
