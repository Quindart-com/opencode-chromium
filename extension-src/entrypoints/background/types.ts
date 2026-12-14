import type { Browser,WxtBrowser } from "wxt/browser";
import type { z } from "zod/mini";
import type { UrlPolicyConfig } from "../../../src/browser/url-policy.ts";
import type { TabCdpRequest } from "../../../src/shared/cdp.ts";
import type { uploadInfoSchema } from "./popup-schema.ts";

// Composition modules receive a shared wiring bag; each module immediately
// destructures its owned dependencies and exposes a narrow public API.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BackgroundRuntimeDependencies = Record<string, any>;

export interface OriginalTabGroup {
  id: number;
  windowId: number;
  replacementId?: number;
  title?: string;
  color: `${Browser.tabGroups.Color}`;
}

export interface ExtensionSession {
  tabIds: Set<number>;
  tabOrigins: Map<number, string>;
  tabGroups?: Map<number, { id: number; windowId: number; origin: "existing" | "session" }>;
  originalTabGroups?: Map<number, OriginalTabGroup>;
  creationRequestIds?: Map<number, string>;
  lastActivityAt: number;
  name: string | null;
  groupId: number | null;
  activeTabId: number | null;
  currentTurnId: string | null;
  urlPolicy?: UrlPolicyConfig;
  navigationWarnings?: { tabId: number; code: string }[];
}

export interface TabOwner {
  sessionId: string;
  session: ExtensionSession;
  origin: string;
}

export interface TraceBuffer {
  chunks: string[];
  eventCount: number;
  overflowed: boolean;
  complete: boolean;
  endTime: number | null;
  startedAt: string;
}

export type ChromeCall = <T>(fn: (done: (result: T) => void) => void) => Promise<T>;
export type WithTabLock = <T>(tabId: number, action: () => Promise<T>, deadlineAt?: number, method?: string) => Promise<T>;

export interface AttachDependencies {
  generation?(tabId: number): number;
  trackPending?<T>(tabId: number, task: Promise<T>): void;
  chrome: WxtBrowser;
  withTabLock: WithTabLock;
  attachedTabs: Map<number, string>;
  isBrowserInternalUrl(url: string | undefined): boolean;
  getTab(tabId: number): Promise<Browser.tabs.Tab>;
  chromeCall: ChromeCall;
}

export interface DebuggerDependencies extends AttachDependencies {
  verifyControlledTab?(sessionId: string, tabId: number, tab: Browser.tabs.Tab): Promise<unknown>;
  onAttached?(tabId: number, deadlineAt: number): Promise<unknown>;
  keepAttached?(tabId: number): boolean;
  DEBUGGER_VERSION: string;
  errorMessage(error: unknown): string;
  sendCdpCommand: TabCdpRequest;
  DEFAULT_CDP_TIMEOUT_MS: number;
}

export type UploadInfo = z.output<typeof uploadInfoSchema>;
export type UploadFile = UploadInfo["files"][number];
export interface UploadDependencies {
  chrome: WxtBrowser;
  describe(files: string[]): Promise<UploadInfo>;
  snapshot(token: string): Promise<{ files: string[] }>;
  release(token: string): Promise<unknown>;
  timeoutMs?: number;
}
