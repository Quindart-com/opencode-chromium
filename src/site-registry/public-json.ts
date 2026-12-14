// Share a provider budget across tabs and sessions in this runtime. Never cache data.
const budgets = new Map<string, { starts: number[]; retryAt: number }>();

function throttled(retryAt: number) {
  return Object.assign(Error("SITE_PROVIDER_THROTTLED until " + new Date(retryAt).toISOString()),
    { code: "SITE_PROVIDER_THROTTLED", retryAt, retryable: false });
}

export async function publicJson(target: string, request = fetch): Promise<unknown> {
  const { origin } = new URL(target);
  const now = Date.now();
  let budget = budgets.get(origin);
  if (!budget) {
    if (budgets.size >= 64) budgets.delete(budgets.keys().next().value!);
    budget = { starts: [], retryAt: 0 };
    budgets.set(origin, budget);
  }
  while (budget.starts.length && budget.starts[0]! <= now - 60000) budget.starts.shift();
  if (budget.retryAt > now) throw throttled(budget.retryAt);
  if (budget.starts.length >= 12) throw throttled(budget.starts[0]! + 60000);
  budget.starts.push(now);
  const response = await request(target, {
    credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    const headers = response.headers;
    if (response.status === 429 || (response.status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after") || origin === "https://registry.npmjs.org"))) {
      const after = headers.get("retry-after") ?? "";
      const retry = /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after);
      const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
      const retryAt = Math.min(Date.now() + 86400000, Math.max(Date.now() + 60000, retry || 0, reset || 0));
      budget.retryAt = Math.max(budget.retryAt, retryAt);
      throw throttled(retryAt);
    }
    throw Error("SITE_PROVIDER_UNAVAILABLE");
  }
  if (!/^application\/(?:[\w.+-]+\+)?json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    throw Error("SITE_SCHEMA_MISMATCH");
  }
  const reader = response.body?.getReader();
  if (!reader) throw Error("SITE_SCHEMA_MISMATCH");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 131072) throw Error("SITE_RESPONSE_TOO_LARGE");
      text += decoder.decode(part.value, { stream: true });
    }
  } finally { await reader.cancel(); }
  return JSON.parse(text + decoder.decode());
}
