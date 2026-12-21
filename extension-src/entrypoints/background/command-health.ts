import { beforeDeadline, deadlineError } from "../../../src/shared/deadline.ts";

export type BlockerKind = "attach" | "detach" | "debugger_setup" | "cursor" | "dispatch" | "gesture" | "command";
type Blocker = { kind: BlockerKind; method: string; startedAt: number };
type Dialog = { type: string; openedAt: string; sessionId?: string };
type Lifetime = { generation: number; detachedGeneration: number; closed: boolean };
export class CommandHealth {
  private readonly queues = new Map<number, Promise<void>>();
  private readonly pending = new Map<number, Blocker>();
  private readonly dialogs = new Map<number, Dialog>();
  private readonly failures = new Map<number, string>();
  private readonly lifetimes = new Map<number, Lifetime>();
  private readonly successes = new Map<number, string>();
  private readonly lifecycle = new Map<number, Map<Promise<unknown>, Blocker>>();

  track<T>(tabId: number, task: Promise<T>, kind: BlockerKind, method: string, startedAt = Date.now()) {
    const tasks = this.lifecycle.get(tabId) ?? new Map<Promise<unknown>, Blocker>();
    tasks.set(task, { kind, method, startedAt });
    this.lifecycle.set(tabId, tasks);
    const clear = () => { tasks.delete(task); if (!tasks.size && this.lifecycle.get(tabId) === tasks) this.lifecycle.delete(tabId); };
    void task.then(clear, clear);
  }

  blocker(tabId: number) {
    const blocker = this.lifecycle.get(tabId)?.values().next().value ?? this.pending.get(tabId);
    return blocker ? { ...blocker, ageMs: Date.now() - blocker.startedAt, startedAt: new Date(blocker.startedAt).toISOString() } : null;
  }

  lifetime(tabId: number) {
    let lifetime = this.lifetimes.get(tabId);
    if (!lifetime) {
      lifetime = { generation: 1, detachedGeneration: 0, closed: false };
      this.lifetimes.set(tabId, lifetime);
    }
    return lifetime;
  }
  generation(tabId: number) { return this.lifetimes.get(tabId)?.generation ?? 0; }
  idle(tabId?: number) {
    return tabId === undefined ? this.queues.size === 0 && this.pending.size === 0 && this.lifecycle.size === 0
      : !this.queues.has(tabId) && !this.pending.has(tabId) && !this.lifecycle.has(tabId);
  }
  canCleanup(tabId: number) {
    return !this.queues.has(tabId) && !this.pending.has(tabId) && !this.lifecycleBlocksCleanup(tabId);
  }
  private lifecycleBlocksCleanup(tabId: number) {
    for (const blocker of this.lifecycle.get(tabId)?.values() ?? [])
      if (blocker.kind !== "debugger_setup") return true;
    return false;
  }
  invalidate(tabId: number) {
    const lifetime = this.lifetimes.get(tabId);
    if (lifetime) lifetime.generation++;
  }
  detached(tabId: number) {
    this.invalidate(tabId);
    const lifetime = this.lifetimes.get(tabId);
    if (lifetime) lifetime.detachedGeneration = lifetime.generation;
    // These commands only configure the old debugger session.
    const tasks = this.lifecycle.get(tabId);
    if (!tasks) return;
    for (const [task, blocker] of tasks) if (blocker.kind === "debugger_setup") tasks.delete(task);
    if (!tasks.size) this.lifecycle.delete(tabId);
  }
  dialog(tabId: number) { return this.dialogs.get(tabId); }
  event(tabId: number, method: string, params: Record<string, unknown>, sessionId?: string) {
    if (method === "Page.javascriptDialogOpening") this.dialogs.set(tabId, { type: String(params.type ?? "unknown"), openedAt: new Date().toISOString(), ...(sessionId ? { sessionId } : {}) });
    if (method === "Page.javascriptDialogClosed") { this.dialogs.delete(tabId); this.failures.delete(tabId); }
  }
  recovered(tabId: number) { this.failures.delete(tabId); }
  removed(tabId: number) { this.invalidate(tabId); this.dialogs.delete(tabId); this.failures.delete(tabId); this.successes.delete(tabId); }
  close(tabId: number) {
    const lifetime = this.lifetimes.get(tabId);
    if (lifetime) lifetime.closed = true;
    this.lifetimes.delete(tabId);
    this.removed(tabId);
    this.queues.delete(tabId);
    this.pending.delete(tabId);
    this.lifecycle.delete(tabId);
  }
  snapshot(tabIds: Iterable<number>) {
    return [...tabIds].map(tabId => {
      const pending = this.pending.get(tabId);
      return { tabId, actionable: this.dialogs.has(tabId) || this.failures.has(tabId) || this.lifecycle.has(tabId) ? false : pending || !this.successes.has(tabId) ? null : true,
        lastSuccessfulCommandAt: this.successes.get(tabId) ?? null,
        pending: pending ? { method: pending.method, phase: "command", startedAt: new Date(pending.startedAt).toISOString() } : null,
        blocker: this.blocker(tabId), dialog: this.dialogs.get(tabId) ?? null, error: this.failures.get(tabId) ?? null };
    });
  }
  async run<T>(tabId: number, operation: () => Promise<T>, deadlineAt = Date.now() + 10000, method = "browser command", cleanupGraceMs = 0, canDetach = false): Promise<T> {
    const lifetime = this.lifetime(tabId);
    const checkOpen = () => {
      if (lifetime.closed) throw Object.assign(new Error(`Tab ${tabId} no longer exists.`), { code: "TAB_NOT_FOUND", uncertain: false, executionState: "not_started" });
    };
    const previous = this.queues.get(tabId) ?? Promise.resolve();
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const stored = previous.catch(() => {}).then(() => gate);
    this.queues.set(tabId, stored);
    // An expired waiter releases its gate, but its tail still includes the predecessor.
    void stored.then(() => { if (this.queues.get(tabId) === stored) this.queues.delete(tabId); });
    let dequeued = false;
    try {
      await beforeDeadline(() => previous.catch(() => {}), deadlineAt, { tabId, method, phase: "queue", executionState: "not_started" });
      dequeued = true;
      checkOpen();
      if (this.lifecycle.has(tabId) && (!canDetach || this.lifecycleBlocksCleanup(tabId))) {
        const blocker = this.blocker(tabId)!;
        throw Object.assign(new Error(`Previous browser work is still pending: ${blocker.method}.`), { code: "TAB_UNHEALTHY", uncertain: false, executionState: "not_started", details: { tabId, method, phase: "queue", blocker } });
      }
      const pending = { kind: "command", method, startedAt: Date.now() } as const;
      this.pending.set(tabId, pending);
      let settled = false;
      let task: Promise<T> | undefined;
      try {
        const result = await beforeDeadline(() => {
          checkOpen();
          if (deadlineAt <= Date.now()) throw deadlineError({ tabId, method, phase: "command", executionState: "not_started" });
          task = operation().finally(() => { settled = true; });
          return task;
        }, deadlineAt + cleanupGraceMs, { tabId, method, phase: "command", dialogType: this.dialog(tabId)?.type });
        if (!lifetime.closed) {
          this.failures.delete(tabId);
          this.successes.set(tabId, new Date().toISOString());
        }
        return result;
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "TIMEOUT") {
          if (task && !settled && !lifetime.closed) {
            this.invalidate(tabId);
            this.track(tabId, task, "command", method, pending.startedAt);
          }
          if ("details" in error && error.details && typeof error.details === "object") Object.assign(error.details, { dialogType: this.dialog(tabId)?.type });
        }
        if (!lifetime.closed) this.failures.set(tabId, error instanceof Error ? error.message : String(error));
        throw error;
      } finally { if (this.pending.get(tabId) === pending) this.pending.delete(tabId); }
    } finally {
      release();
      if (dequeued) await stored;
    }
  }
}
