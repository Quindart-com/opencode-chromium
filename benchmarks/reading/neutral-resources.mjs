import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync } from "node:child_process";

// Use an OS snapshot, not browser automation's "pages" count or the native host PID alone.
export function processTrees(processes, hostPid, mcpPid, browserName) {
  const map = new Map(processes.map(p => [p.pid, p]));
  const chain = pid => {
    const ids = [];
    while (map.has(pid) && !ids.includes(pid)) { ids.push(pid); pid = map.get(pid).parent; }
    return ids;
  };
  const ancestors = chain(hostPid);
  const browserRoot = ancestors.filter(id => map.get(id).name.toLowerCase() === browserName.toLowerCase()).at(-1);
  assert(browserRoot && map.has(mcpPid), "Missing disposable browser or MCP process root");
  // The native supervisor may be a child of a command launcher below the browser.
  const nearestBrowser = ancestors.findIndex(id => map.get(id).name.toLowerCase() === browserName.toLowerCase());
  const nativeRoot = ancestors[nearestBrowser - 1];
  const trees = { browser: [], runtime: [] };
  for (const p of processes) {
    const ids = chain(p.pid);
    if (ids.includes(nativeRoot) || ids.includes(mcpPid)) trees.runtime.push(p);
    else if (ids.includes(browserRoot)) trees.browser.push(p);
  }
  return trees;
}

function snapshot(arm, executable) {
  assert.equal(process.platform, "win32", "Process-tree sampler currently supports Windows");
  const cmd = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,KernelModeTime,UserModeTime,WorkingSetSize | ConvertTo-Json -Compress";
  const rows = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd],
    { windowsHide: true, encoding: "utf8", timeout: 15000, maxBuffer: 8 * 1024 * 1024 }));
  return processTrees(rows.map(p => ({ pid: p.ProcessId, parent: p.ParentProcessId, name: p.Name, born: String(p.CreationDate),
    cpuMs: (Number(p.KernelModeTime) + Number(p.UserModeTime)) / 10000, rssBytes: Number(p.WorkingSetSize) })),
    arm.hostPid, arm.mcpPid, path.basename(executable));
}

export function difference(before, after) {
  const id = p => p.pid + "/" + p.born;
  const start = new Map(before.map(p => [id(p), p]));
  const exited = before.filter(p => !after.some(q => id(p) === id(q))).length;
  const total = (rows, key) => rows.reduce((n, p) => n + p[key], 0);
  return { startup: { processes: before.length, rssBytes: total(before, "rssBytes"), cumulativeCpuMs: total(before, "cpuMs") },
    after: { processes: after.length, rssBytes: total(after, "rssBytes"), cumulativeCpuMs: total(after, "cpuMs") },
    observedWorkloadCpuMs: after.reduce((n, p) => n + Math.max(0, p.cpuMs - (start.get(id(p))?.cpuMs ?? 0)), 0),
    exitedBeforeSecondSample: exited };
}

export async function resourceTrial(arm, executable, site, task, workload) {
  const before = snapshot(arm, executable);
  const session = arm.session(), calls = [];
  site.open(task);
  try {
    await session.open(site.origin + task.entry);
    const observations = [];
    for (let i = 0; i < 5; i++) {
      let error = null;
      try {
        const reply = await session.invoke(calls, "browser_observe", { mode: workload });
        assert.equal(calls.at(-1).outcome, "ok", reply.text.slice(0, 500));
        if (workload === "screenshot") {
          assert(reply.result.content.some(b => b.type === "image" && b.data?.length > 0), "Missing image");
          assert.equal(reply.imagePage, task.entry, "Image came from a different document");
        }
        else if (i === 0) assert(reply.text.includes(task.expected.source) && reply.text.includes(task.expected.answer), "Missing initial evidence");
      } catch (cause) { error = cause.message; }
      observations.push({ ok: error === null, error });
    }
    assert.deepEqual(site.journal(), []);
    const after = snapshot(arm, executable);
    return { observations: calls.length, results: observations, workloadVerified: observations.every(r => r.ok),
      browser: difference(before.browser, after.browser), runtime: difference(before.runtime, after.runtime) };
  } finally { await session.finish(); }
}
