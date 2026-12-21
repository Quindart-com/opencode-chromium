import { Buffer } from "node:buffer";
import type { ArtifactStore } from "../core/artifacts.ts";
import { failureHint } from "../core/failure-context.ts";
import { isRecord,record } from "../shared/values.ts";
export type ImageCandidate = { mimeType: string; base64?: string; artifactId?: string; uri?: string } & Record<string, unknown>;
export function inlineImagePayload(value: unknown): (ImageCandidate & { base64: string }) | null {
  return isRecord(value) && typeof value.base64 === "string" && typeof value.mimeType === "string" && value.mimeType.startsWith("image/")
    ? { ...value, mimeType: value.mimeType, base64: value.base64 } : null;
}
export function* imageCandidates(value: unknown, depth = 0): Generator<ImageCandidate> {
  if (!isRecord(value) || depth > 4) return;
  const inline = inlineImagePayload(value);
  if (inline) { yield inline; return; }
  if (typeof value.mimeType === "string" && value.mimeType.startsWith("image/") && !value.base64) {
    const artifactId = typeof value.artifactId === "string" ? value.artifactId : undefined;
    const uri = typeof value.uri === "string" ? value.uri : undefined;
    if (artifactId || uri) { yield { ...value, mimeType: value.mimeType, artifactId, uri }; return; }
  }
  for (const child of Object.values(value)) {
    if (Array.isArray(child)) for (const entry of child) yield* imageCandidates(entry, depth + 1);
    else if (isRecord(child)) yield* imageCandidates(child, depth + 1);
  }
}
export function sanitizeImages(value: unknown, delivery: string, depth = 0): unknown {
  if (!value || typeof value !== "object" || depth > 4) return value;
  if (Array.isArray(value)) return value.map(entry => sanitizeImages(entry, delivery, depth + 1));
  const inline = inlineImagePayload(value);
  if (inline) {
    const { base64, ...rest } = inline;
    return { ...rest, base64Bytes: Math.floor(base64.replace(/=+$/, "").length * 0.75), imageDelivery: delivery };
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, sanitizeImages(child, delivery, depth + 1)]));
}

const IMAGE_ATTACHMENT_LIMIT = 4;

export function collectImageContent<T>(result: unknown, artifacts: Pick<ArtifactStore, "read"> | undefined, render: (mimeType: string, base64: string) => T, normalizeInline = false): T[] {
  const images: T[] = [];
  try {
    for (const candidate of imageCandidates(result)) {
      if (images.length >= IMAGE_ATTACHMENT_LIMIT) break;
      if (typeof candidate.base64 === "string") {
        const base64 = normalizeInline ? Buffer.from(candidate.base64, "base64").toString("base64") : candidate.base64;
        images.push(render(candidate.mimeType, base64));
      } else {
        const artifact = artifacts?.read(candidate.artifactId ?? candidate.uri ?? "");
        if (artifact?.data) images.push(render(candidate.mimeType, Buffer.from(artifact.data).toString("base64")));
      }
    }
    return images;
  } catch {
    // Images are an enhancement. A delivery failure leaves the tool text available.
    return [];
  }
}

function withoutViewRepeats(value: Record<string, unknown>) {
  const header = typeof value.view === "string" ? value.view.split("\n", 1)[0] : undefined;
  if (!header) return value;
  const copy = { ...value };
  const scroll = header.lastIndexOf(" | scroll ");
  if (typeof copy.url === "string" && scroll >= 0 && header.slice(0, scroll).endsWith(` | ${copy.url}`)) delete copy.url;
  if (typeof copy.title === "string" && header.startsWith(`${copy.title} | `)) delete copy.title;
  return copy;
}

function compactError(value: Record<string, unknown>) {
  if (value.hint === failureHint("INVALID_REQUEST")) return { ...value, hint: "Check the arguments, profile and tab before retrying once." };
  if (value.hint !== failureHint("BROWSER_OPERATION_FAILED")) return value;
  return { ...value, hint: value.code === "CAPABILITY_PACK_NOT_FOUND"
    ? "Check the capability pack name." : "Re-read the page and revise the step before retrying." };
}

function compactObservation(value: Record<string, unknown>) {
  if (isRecord(value.error)) return { ...value, error: compactError(value.error) };
  const frame = record(value.observation).frameId;
  if (typeof frame !== "string") return withoutViewRepeats(value);
  const withoutFrame = (node: unknown) => {
    if (!isRecord(node) || node.frameId !== frame) return node;
    const { frameId: _frame, ...rest } = node;
    return rest;
  };
  const compact = { ...value };
  for (const key of ["results", "elements", "ancestors", "children", "siblings", "nearbyInteractives"]) {
    const nodes = value[key];
    if (Array.isArray(nodes)) compact[key] = nodes.map(withoutFrame);
  }
  for (const key of ["target", "contextRoot"]) {
    if (Object.hasOwn(value, key)) compact[key] = withoutFrame(value[key]);
  }
  return compact;
}

function compactCapabilities(value: Record<string, unknown>) {
  if (!Array.isArray(value.capabilities)) return value;
  return { ...value, capabilities: value.capabilities.map(item => {
    if (!isRecord(item)) return item;
    const compact = { ...item };
    if (item.version === value.version) delete compact.version;
    if (item.description === `${item.name} via the shared browser operation engine.`) delete compact.description;
    const required = Array.isArray(item.required) ? item.required : [];
    if (Object.entries(record(item.example)).every(([key, example]) => required.includes(key) && example === `<${key}>`)) delete compact.example;
    return compact;
  }) };
}

// Structured replies carry the full fields. Text can inherit a repeated frame or
// profile and use the artifact URI in place of its component IDs.
export function agentText(value: unknown, profile?: unknown, sessionId?: unknown) {
  if (!isRecord(value)) return value;
  const { pluginVersion: _version, ...copy } = value;
  if (typeof profile === "string" && copy.profileId === profile) delete copy.profileId;
  if (value.ok === true && typeof sessionId === "string" && copy.sessionId === sessionId) delete copy.sessionId;
  if (isRecord(value.error)) copy.error = compactError(value.error);
  if (Array.isArray(value.results)) copy.results = value.results.map((step, position) => {
    if (!isRecord(step)) return step;
    const { index, ...rest } = step;
    const compact: Record<string, unknown> = index === position ? rest : { ...step };
    if (isRecord(step.error)) compact.error = compactError(step.error);
    if (isRecord(step.settle) && isRecord(step.settle.error)) compact.settle = { ...step.settle, error: compactError(step.settle.error) };
    if (isRecord(step.result)) {
      const { profileId, tabId, ...result } = step.result;
      compact.result = { ...result,
        ...(profileId !== undefined && profileId !== value.profileId ? { profileId } : {}),
        ...(tabId !== undefined && tabId !== value.tabId ? { tabId } : {}) };
    }
    return compact;
  });
  if (isRecord(value.observation)) copy.observation = compactObservation(value.observation);
  if (isRecord(value.result)) {
    copy.result = value.status === "capabilities" ? compactCapabilities(value.result)
      : value.status === "observed" ? compactObservation(value.result) : withoutViewRepeats(value.result);
  }
  if (isRecord(value.artifact)) {
    const { artifactId, sessionId, ...artifact } = value.artifact;
    const expected = typeof sessionId === "string" && typeof artifactId === "string"
      ? `browser://sessions/${encodeURIComponent(sessionId)}/artifacts/${artifactId}` : undefined;
    if (expected && artifact.uri === expected) copy.artifact = artifact;
  }
  return copy;
}

export function artifactResultText(sanitized: unknown, limit: number, fallback: string, input?: unknown) {
  const { profile, sessionId } = record(input);
  const compact = agentText(sanitized, profile, sessionId);
  const text = JSON.stringify(compact) ?? "null";
  if (text.length <= limit) return text;
  const { ok, status, sessionId: resultSessionId, summary, artifact, authorization } = record(compact);
  return JSON.stringify({ ok, status, sessionId: resultSessionId, summary: summary ?? fallback, artifact,
    ...(authorization ? { authorization } : {}) });
}
