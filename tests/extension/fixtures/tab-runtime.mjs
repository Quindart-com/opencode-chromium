import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";

async function bundle(engine) {
  const build = await Bun.build({
    entrypoints: [fileURLToPath(new URL("../../../extension-src/entrypoints/background/runtime.ts", import.meta.url))],
    target: "browser",
    format: "iife",
    define: { "import.meta.env.BROWSER": JSON.stringify(engine), "import.meta.env.WXT_SITE_REGISTRY_DEV": '""' },
    plugins: [{
      name: "synthetic-browser",
      setup(builder) {
        builder.onResolve({ filter: /^wxt\/browser$/ }, () => ({ path: "browser", namespace: "audit" }));
        builder.onLoad({ filter: /.*/, namespace: "audit" }, () => ({
          contents: "export const browser = globalThis.auditBrowser;",
          loader: "js",
        }));
      },
    }],
  });
  return build.outputs[0].text();
}
const chromium = await bundle("chrome");
const profile_id = "audit-profile";
const origin = "https://audit.invalid";

function event() {
  const listeners = [];
  return {
    addListener: listener => listeners.push(listener),
    emit: (...args) => { for (const listener of listeners) listener(...args); },
  };
}

export function createAuditBrowser(engine = "chrome", evaluate) {
  const tabs = new Map();
  const groups = new Map([[900, { id: 900, windowId: 1, title: "Personal", color: "purple" }]]);
  const storage = { OPENCODE_BROWSER_PROFILE: { profileId: profile_id } };
  const attached = new Set();
  const pressed = new Set();
  const effects = [];
  const faults = new Set();
  const pendingReads = new Map();
  const pendingOperations = new Map();
  const reads = { tab: 0, group: 0 };
  let nextTab = 0;
  let nextGroup = 0;
  let onUpdated;
  let updateGroup;
  let emitGroup;
  const debuggerEvent = event(), debuggerDetach = event();
  let move;
  let call;
  async function pauseIfRequested(operation) {
    const barrier = pendingOperations.get(operation);
    if (barrier) {
      pendingOperations.delete(operation);
      barrier.entered.resolve();
      await barrier.resume.promise;
    }
  }
  function addTab(props) {
    const id = ++nextTab;
    const tab = { id, windowId: 1, groupId: -1, url: origin, title: "Fixture", ...props };
    tabs.set(id, tab);
    return { ...tab };
  }
  async function boot() {
    const connected = Promise.withResolvers();
    const onMessage = event();
    const responses = new Map();
    let nextRequest = 0;
    onUpdated = event();
    const onRemoved = event(), onDetached = event(), onAttached = event(), onGroupUpdated = event();
    emitGroup = group => onGroupUpdated.emit(group);
    updateGroup = (id, patch) => {
      Object.assign(groups.get(id), patch);
      const updated = { ...groups.get(id) };
      setTimeout(() => onGroupUpdated.emit(updated), 0);
    };
    move = (id, windowId, groupId) => {
      onDetached.emit(id, { oldWindowId: tabs.get(id).windowId });
      Object.assign(tabs.get(id), { windowId, groupId });
      onUpdated.emit(id, { groupId }, { ...tabs.get(id) });
      onAttached.emit(id, { newWindowId: windowId });
    };
    function setGroup(id, groupId) {
      const tab = tabs.get(id);
      const old = tab.groupId;
      tab.groupId = groupId;
      if (old !== groupId) onUpdated.emit(id, { groupId }, { ...tab });
    }
    const auditBrowser = {
      runtime: {
        id: "audit-extension", getManifest: () => ({ version: "1.0.0" }),
        onStartup: event(), onInstalled: event(), onConnect: event(), onMessage: event(),
        connectNative() {
          connected.resolve();
          return {
            onMessage, onDisconnect: event(),
            postMessage(message) {
              if (message.method && message.id !== undefined) {
                const reply = () => onMessage.emit({ id: message.id, result: {} });
                if (message.method === "firefox.detach") void pauseIfRequested("detach").then(reply);
                else queueMicrotask(reply);
              } else if (responses.has(message.id)) {
                responses.get(message.id)(message);
                responses.delete(message.id);
              }
            },
          };
        },
      },
      storage: { local: {
        get: async keys => structuredClone(Object.fromEntries([keys].flat().map(key => [key, storage[key]]))),
        set: async data => {
          if ("OPENCODE_BROWSER_SESSIONS" in data) await pauseIfRequested("persistSessions");
          if (faults.has("persistSessions") && "OPENCODE_BROWSER_SESSIONS" in data) {
            throw new Error("Synthetic session storage failure");
          }
          Object.assign(storage, structuredClone(data));
        },
      } },
      alarms: { create() {}, onAlarm: event() },
      windows: {
        onRemoved: event(),
        getAll: async () => [{ id: 1, focused: true }],
        update: async id => {
          if (pendingOperations.has("focusWindow")) await pauseIfRequested("focusWindow");
          if (faults.has("focusWindow")) throw new Error("Synthetic window focus failure");
          return { id, focused: true };
        },
      },
      management: { getSelf: async () => ({ installType: "development" }) },
      tabs: {
        onUpdated, onRemoved, onDetached, onAttached,
        create: async props => addTab(props),
        remove: async id => {
          if (faults.has("remove")) throw new Error("Synthetic close failure");
          tabs.delete(id);
          onRemoved.emit(id);
        },
        sendMessage: async (id, state) => {
          effects.push({ method: "cursor", id, visible: state.visible });
          await pauseIfRequested(state.visible ? "cursor.show" : "cursor.hide");
        },
        get: async id => {
          reads.tab++;
          if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
          const barrier = pendingReads.get(id);
          if (barrier && barrier.skip-- === 0) {
            pendingReads.delete(id);
            barrier.entered.resolve();
            await barrier.resume.promise;
          }
          return { ...tabs.get(id) };
        },
        query: async ({ groupId }) => [...tabs.values()].filter(tab => groupId === undefined || tab.groupId === groupId),
        update: async (id, patch) => {
          if (faults.has("activateTab")) throw new Error("Synthetic tab activation failure");
          const tab = tabs.get(id);
          Object.assign(tab, patch);
          return { ...tab };
        },
        group: async ({ tabIds, groupId, createProperties }) => {
          if (faults.has("group")) throw new Error("Synthetic grouping failure");
          if (groupId === undefined) {
            groupId = ++nextGroup;
            groups.set(groupId, { id: groupId, windowId: createProperties.windowId, color: "grey" });
            // Chrome reports a new group's automatic colour, in order before later updates.
            const created = groupId;
            const automatic = { ...groups.get(created) };
            setTimeout(() => onGroupUpdated.emit(automatic), 0);
          }
          for (const id of tabIds) setGroup(id, groupId);
          return groupId;
        },
        ungroup: async id => setGroup(id, -1),
        reload: async id => { effects.push({ method: "reload", id }); },
      },
      tabGroups: {
        onUpdated: onGroupUpdated,
        get: async id => {
          reads.group++;
          if (!groups.has(id)) throw new Error("No synthetic group");
          if (pendingOperations.has("readGroup")) await pauseIfRequested("readGroup");
          return { ...groups.get(id) };
        },
        update: async (id, patch) => {
          if (faults.has("color")) throw new Error("Synthetic color failure");
          Object.assign(groups.get(id), patch);
          const updated = { ...groups.get(id) };
          setTimeout(() => onGroupUpdated.emit(updated), 0);
          if (patch.color === "blue") await pauseIfRequested("reviewGrouping");
        },
      },
      scripting: { executeScript: async () => { await pauseIfRequested("script"); return []; } },
      debugger: {
        onEvent: debuggerEvent, onDetach: debuggerDetach,
        attach: async ({ tabId }) => {
          await pauseIfRequested("attach");
          attached.add(tabId);
          effects.push({ method: "attach", id: tabId });
        },
        detach: async ({ tabId }) => {
          await pauseIfRequested("detach");
          if (faults.has("detach")) throw new Error("Synthetic debugger detach failure");
          attached.delete(tabId);
        },
        sendCommand: ({ tabId }, method, params, done) => {
          effects.push({ method, id: tabId });
          if (pendingOperations.has(method)) {
            void pauseIfRequested(method).then(() => done({}));
            return;
          }
          if (evaluate && method === "Page.getFrameTree") return done({ frameTree: { frame: { id: "main" } } });
          if (evaluate && method === "Page.createIsolatedWorld") return done({ executionContextId: 7 });
          if (evaluate && method === "Runtime.evaluate") return done(evaluate(params));
          if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed" && pendingOperations.has("mousePressed")) {
            void pauseIfRequested("mousePressed").then(() => { pressed.add(tabId); done({}); });
            return;
          }
          if (method === "Input.dispatchMouseEvent") {
            if (params.type === "mouseMoved" && faults.has("movePointer")) {
              auditBrowser.runtime.lastError = { message: "Synthetic mouse move failure" };
              try { done({}); } finally { delete auditBrowser.runtime.lastError; }
              return;
            }
            if (params.type === "mousePressed") pressed.add(tabId);
            if (params.type === "mouseReleased") pressed.delete(tabId);
          }
          done({});
        },
        getTargets: async () => [...tabs.values()].map(({ id, url, title }) => ({ id: String(id), type: "page", tabId: id, url, title, attached: attached.has(id) })),
      },
    };
    if (engine === "firefox") {
      delete auditBrowser.tabGroups;
      delete auditBrowser.tabs.group;
      delete auditBrowser.tabs.ungroup;
    }
    runInNewContext(engine === "firefox" ? await bundle(engine) : chromium, {
      auditBrowser, addEventListener() {}, navigator: { userAgent: "Chrome/1", onLine: true },
      crypto, URL, URLSearchParams, TextEncoder, setTimeout, clearTimeout, console,
    }, { filename: "synthetic-extension.js" });
    await connected.promise;
    call = (method, session_id, params = {}) => {
      const id = ++nextRequest;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No response for ${method}`)), 2000);
        responses.set(id, response => { clearTimeout(timer); resolve(response); });
        onMessage.emit({ id, method, params: { profile_id, session_id, ...params } });
      });
    };
  }
  return {
    addTab, tabs, groups, attached, pressed, effects, faults, boot, storage, reads,
    emitDebuggerEvent: debuggerEvent.emit,
    disconnectDebugger(tabId) {
      attached.delete(tabId);
      debuggerDetach.emit({ tabId }, "canceled_by_user");
    },
    move: (...args) => move(...args),
    updateGroup: (...args) => updateGroup(...args),
    // Deliver a group event without changing the group, like a late automatic colour from Chrome.
    emitGroupEvent: group => emitGroup(group),
    pauseOperation(operation) {
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      pendingOperations.set(operation, { entered, resume });
      return { entered: entered.promise, resume: resume.resolve };
    },
    fault(name, test) {
      faults.add(name);
      return Promise.resolve().then(test).finally(() => faults.delete(name));
    },
    pauseTabRead(id, skip = 0) {
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      pendingReads.set(id, { entered, resume, skip });
      return { entered: entered.promise, resume: resume.resolve };
    },
    call: (...args) => call(...args),
    update(id, changes, notify) {
      Object.assign(tabs.get(id), changes);
      if (notify) onUpdated.emit(id, changes, { ...tabs.get(id) });
    },
  };
}

