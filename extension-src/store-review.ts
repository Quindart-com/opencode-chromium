import { browser } from "wxt/browser";

const listings = {
  chrome: {
    id: "hdljmmpfnhojebplbbgdgejoobmjcbml",
    href: "https://chromewebstore.google.com/detail/opencode-chromium/hdljmmpfnhojebplbbgdgejoobmjcbml/reviews",
  },
  firefox: {
    id: "opencode-browser-plugin@quindart.com",
    href: "https://addons.mozilla.org/firefox/addon/opencode-browser-plugin/reviews/",
  },
};

type Usage = { sessions: number; firstDay: number; multipleDays: boolean };
const usageKey = "storeReviewUsage";
const dismissedKey = "storeReviewDismissed";
const requiredSessions = 3;
const dayMs = 86_400_000;

async function storeListing() {
  const self = await browser.management.getSelf();
  if (self.installType !== "normal") return null;
  // This file is added after the WXT build, so its path has no generated type.
  const markerUrl = (browser.runtime.getURL as (path: string) => string)("/store-channel.json");
  const marker = await fetch(markerUrl);
  if (!marker.ok) return null;
  const channel: unknown = await marker.json();
  if (channel !== "chrome" && channel !== "firefox") return null;
  const listing = listings[channel];
  return self.id === listing.id ? listing.href : null;
}

// Finalizations can overlap. Serialize their local increments and keep dismissal
// independent so a pending write cannot undo a user's choice.
let recording = Promise.resolve();
export function recordStoreReviewSession(now = Date.now()) {
  recording = recording.then(async () => {
    const stored = await browser.storage.local.get([usageKey, dismissedKey]);
    const usage = stored[usageKey] as Usage | undefined;
    if (stored[dismissedKey] || (usage?.sessions === requiredSessions && usage.multipleDays)) return;
    if (!await storeListing()) return;
    const day = Math.floor(now / dayMs);
    const firstDay = usage?.firstDay ?? day;
    await browser.storage.local.set({ [usageKey]: {
      sessions: Math.min(requiredSessions, (usage?.sessions ?? 0) + 1),
      firstDay,
      multipleDays: usage?.multipleDays === true || day > firstDay,
    } satisfies Usage });
  }).catch(() => {});
  return recording;
}

export async function storeReviewInvitation() {
  try {
    const stored = await browser.storage.local.get([usageKey, dismissedKey]);
    const usage = stored[usageKey] as Usage | undefined;
    return !stored[dismissedKey] && usage?.sessions === requiredSessions && usage.multipleDays ? await storeListing() : null;
  } catch {
    return null;
  }
}

export function dismissStoreReview() {
  return browser.storage.local.set({ [dismissedKey]: true });
}
