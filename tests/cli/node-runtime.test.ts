import { expect,test } from "bun:test";
import { hostWrapperSource } from "../../src/cli/native-host.ts";
import { selectNodeRuntime,type NodeRuntimeDeps } from "../../src/shared/node-runtime.ts";

const SYSTEM = "/opt/nodejs/bin/node";
const MANAGED = "/home/fixture/Browser Runtime/node/node";
const CACHE = "/project/.build/node24-npm-cache/node.exe";
const PRIVATE = "/home/fixture/.cache/codex-runtimes/node/bin/node";
const deps = (over: Partial<NodeRuntimeDeps> & { versions?: Record<string, string> } = {}): NodeRuntimeDeps => ({
  execPath: SYSTEM, version: "24.1.0", pathCandidates: () => [],
  versionOf: file => over.versions?.[file] ?? null, exists: () => true, ...over,
});

test("keeps a valid managed interpreter stable across setup runs", () => {
  expect(selectNodeRuntime(deps({ versions: { [MANAGED]: "v24.2.0" } }), MANAGED)).toEqual({ execPath: MANAGED });
  expect(selectNodeRuntime(deps(), MANAGED)).toEqual({ execPath: SYSTEM });
});

test("repairs a missing or transient interpreter with a suitable system node", () => {
  expect(selectNodeRuntime(deps({ execPath: CACHE, pathCandidates: () => [PRIVATE, "/gone/node", "/new/node"],
    exists: file => file !== "/gone/node", versions: { [PRIVATE]: "v25.0.0", "/new/node": "v24.2.0" } }), MANAGED))
    .toEqual({ execPath: "/new/node" });
});

test("stages a managed copy when only a transient Node 24 exists", () => {
  expect(selectNodeRuntime(deps({ execPath: CACHE }), MANAGED)).toEqual({ execPath: MANAGED, copyFrom: CACHE });
  expect(selectNodeRuntime(deps({ execPath: PRIVATE }), MANAGED)).toEqual({ execPath: MANAGED, copyFrom: PRIVATE });
  expect(selectNodeRuntime(deps({ realpath: () => "/tmp/node" }), MANAGED)).toEqual({ execPath: MANAGED, copyFrom: SYSTEM });
  expect(selectNodeRuntime(deps({ version: "22.22.2" }), MANAGED)).toBeNull();
});

test("both launcher formats preserve spaces and shell metacharacters", () => {
  expect(hostWrapperSource("C:\\Node & Tools\\100%\\node.exe", "C:\\Browser Runtime\\host.mjs", true))
    .toContain('"C:\\Node & Tools\\100%%\\node.exe" "C:\\Browser Runtime\\host.mjs"');
  expect(hostWrapperSource("/opt/Node Tools/node", "/home/owner's browser/host.mjs", false))
    .toContain("exec '/opt/Node Tools/node' '/home/owner'\\''s browser/host.mjs'");
});
