import { createHash } from "node:crypto";
import { BrowserRuntimeError } from "./errors.ts";

type TokenReason = "expired" | "already_used" | "unknown";
type Tombstone = { reason: Exclude<TokenReason, "unknown">; until: number };
// The live approval map is the sole authority. Tombstones hold only a digest,
// a rejection reason and an expiration for recent retired tokens.
const tombstones = new WeakMap<object, Map<string, Tombstone>>();
const lifetimeMs = 5 * 60 * 1000;
const maxTombstones = 128;

function digest(token: string) {
  return createHash("sha256").update(token).digest("base64url");
}

export function retireApprovalToken<T>(approvals: Map<string, T>, token: string, reason: Tombstone["reason"], now: number) {
  if (!approvals.delete(token)) return;
  const retired = tombstones.get(approvals) ?? new Map<string, Tombstone>();
  retired.set(digest(token), { reason, until: now + lifetimeMs });
  if (retired.size > maxTombstones) retired.delete(retired.keys().next().value!);
  tombstones.set(approvals, retired);
}

export function pruneApprovalTokens<T extends { expiresAt: number }>(approvals: Map<string, T>, now: number) {
  const retired = tombstones.get(approvals);
  if (retired) for (const [key, entry] of retired) if (entry.until <= now) retired.delete(key);
  for (const [token, approval] of approvals) {
    if (approval.expiresAt <= now) retireApprovalToken(approvals, token, "expired", now);
  }
}

const descriptions: Record<TokenReason, string> = {
  expired: "Approval token expired. Request a fresh approval for the action chain.",
  already_used: "Approval token was already used. Check the original action result before requesting another approval.",
  unknown: "Approval token is unknown. Request approval for the action chain.",
};

export function invalidApprovalToken(approvals: object, token: string, now: number) {
  const retired = token.length === 36 ? tombstones.get(approvals)?.get(digest(token)) : undefined;
  const reason = retired && now < retired.until ? retired.reason : "unknown";
  return new BrowserRuntimeError(descriptions[reason], { code: "APPROVAL_TOKEN_INVALID", details: { reason } });
}
