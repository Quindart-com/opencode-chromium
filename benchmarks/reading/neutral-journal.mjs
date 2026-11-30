import assert from "node:assert/strict";

export function buildOrder(index, engineIndex) {
  const familyRepetition = Math.floor(index / 10);
  return (index + familyRepetition + engineIndex) % 2 ? ["candidate", "base"] : ["base", "candidate"];
}

export function needsWiringReview(row, hosted) {
  if (row.calls.length) return false;
  if (row.reviewDenied && row.status === "approval_denied") return false;
  return !["answered", "invalid_answer"].includes(row.status) || !row.inference.length ||
    (hosted && !row.catalogRequested);
}

export function isHostSetupTimeout(row) {
  return row?.status === "error" && !row.calls.length && !row.decisions?.length && !row.inference.length &&
    !row.catalogRequested && row.error?.includes("Timed out waiting for browser host response");
}

export function completedAttempts(events, stop, hosted) {
  const starts = new Set(), ends = new Set();
  let last;
  for (const event of events) {
    if (event.event === "start") {
      assert(!starts.has(event.id), "Duplicate attempt");
      starts.add(event.id);
    } else {
      assert.equal(event.event, "end");
      assert(starts.has(event.id) && !ends.has(event.id), "Unmatched attempt");
      assert(!event.unsafe && !event.cleanupError, "Previous session has an unsafe or unconfirmed effect");
      ends.add(event.id);
      last = event;
    }
  }
  assert.equal(starts.size, ends.size, "An interrupted trial needs independent effect verification");
  if (stop === "Zero-call session; inspect wiring") {
    assert(last && !last.calls.length && (!needsWiringReview(last, hosted) || isHostSetupTimeout(last)), "The operator did not receive a functioning session");
  } else {
    assert(stop?.startsWith("Included quota metadata unavailable") || stop === "Included subscription quota exhausted",
      "This termination does not qualify for automatic continuation");
  }
  return ends;
}
