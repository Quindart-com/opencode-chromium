import { Buffer } from "node:buffer";
import type { ArtifactStore } from "../core/artifacts.ts";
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

export function artifactResultText(result: unknown, sanitized: unknown, limit: number, fallback: string, metadata?: object) {
  const text = JSON.stringify(sanitized) ?? "null";
  if (text.length <= limit) return text;
  const { ok, status, sessionId, summary, artifact, authorization } = record(result);
  return JSON.stringify({ ok, status, sessionId, summary: summary ?? fallback, artifact,
    ...(authorization ? { authorization } : {}), ...metadata });
}
