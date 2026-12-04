import { expect, test } from "bun:test";
import { JevProvider } from "../../native-host/src/decisions/provider.ts";

const model = "gpt-6-luna";
const request = {
  purpose: "rank" as const,
  context: "sign out",
  instructions: "Match the requested UI target. If unclear, abstain.",
  candidates: [
    { id: "c1", description: "Account settings" },
    { id: "c2", description: "Log out of this device" },
    { id: "c3", description: "Switch account" },
  ],
};
const usage = { input_tokens: 177, output_tokens: 0 };
function answer(choice = "c2", confidence = 0.79, probabilities = { c1: 0.01, c2: 0.83, c3: 0.03, __abstain: 0.13 }) {
  return {
    type: "choice", name: "decision", choice, confidence,
    probabilities: Object.entries(probabilities).map(([value, probability]) => ({ value, probability })),
  };
}
const response = (decision = answer()) => Response.json({ model, answers: [decision], usage });
const provider = (fetcher: typeof fetch) => new JevProvider("synthetic", fetcher, model, 1500, "openai");

test("direct Luna sends the Decisions text contract and accepts a clear zero-output choice", async () => {
  const instance = provider((async (url, init) => {
    expect(url).toBe("https://api.openai.com/v1/decisions");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      model, input: request.context, questions: [{
        type: "choice", name: "decision", instructions: request.instructions,
        choices: [
          { value: "c1", description: "Account settings" },
          { value: "c2", description: "Log out of this device" },
          { value: "c3", description: "Switch account" },
          { value: "__abstain", description: "None of the candidates can be selected reliably from this context." },
        ],
      }],
    });
    return response();
  }) as typeof fetch);
  expect(await instance.decide(request)).toMatchObject({
    status: "selected", candidateId: "c2", ranking: ["c2", "c3", "c1"], confidence: 0.79, usage,
  });
});

test("direct Luna sends a screenshot as shared input alongside the request text", async () => {
  const image = "data:image/png;base64,YQ==";
  const instance = provider((async (_url, init) => {
    expect(JSON.parse(String(init?.body)).input).toEqual([{
      role: "user", content: [{ type: "input_text", text: request.context }, { type: "input_image", image_url: image }],
    }]);
    return response();
  }) as typeof fetch);
  expect(await instance.decide({ ...request, image })).toMatchObject({ status: "selected", candidateId: "c2" });
});

test.each([
  ["weak confidence", answer("c2", 0.55)],
  ["competing choices", answer("c2", 0.79, { c1: 0.36, c2: 0.51, c3: 0.02, __abstain: 0.11 })],
  ["explicit fallback", answer("__abstain", 0.89, { c1: 0.05, c2: 0.01, c3: 0.04, __abstain: 0.90 })],
] as const)("direct Luna abstains on %s", async (_case, decision) => {
  const instance = provider((async () => response(decision)) as typeof fetch);
  expect(await instance.decide(request)).toMatchObject({ status: "abstained", reason: "insufficient_confidence", usage });
});

test("direct Luna records usage for a named refusal", async () => {
  const instance = provider((async () => Response.json({
    model, answers: [{ type: "refusal", name: "decision" }], usage,
  })) as typeof fetch);
  expect(await instance.decide(request)).toMatchObject({ status: "abstained", reason: "provider_refusal", model, usage });
});

test("direct Luna rejects malformed probability distributions", async () => {
  const duplicate = answer();
  duplicate.probabilities.push({ value: "c2", probability: 0.83 });
  const unknown = answer("outside-the-list");
  const unnormalized = answer("c2", 0.95, { c1: 0.5, c2: 0.83, c3: 0.02, __abstain: 0.13 });
  for (const decision of [duplicate, unknown, unnormalized]) {
    const instance = provider((async () => response(decision)) as typeof fetch);
    expect(await instance.decide(request)).toMatchObject({ status: "abstained", reason: "invalid_decision" });
  }
});
