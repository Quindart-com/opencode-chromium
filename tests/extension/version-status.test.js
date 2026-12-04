import assert from "node:assert/strict";
import { test } from "bun:test";
import { EventEmitter } from "node:events";
import { versionNotice, validVersion } from "../../extension-src/version-status.ts";
import { RpcRelay } from "../../native-host/src/rpc-relay.ts";

const connected = { state: "connected", versionChecked: true, nativeHostVersion: "1.7.1", clientVersions: ["1.7.1"] };

test("version notices distinguish matching, older local, older extension, and unknown versions", () => {
  assert.equal(versionNotice("1.7.1", connected), null);
  assert.equal(versionNotice("1.7.1", { ...connected, state: "disconnected" }), null);
  assert.equal(versionNotice("1.7.1", { ...connected, nativeHostVersion: "1.6.5" }).kind, "local");
  assert.equal(versionNotice("1.7.1", { ...connected, clientVersions: ["1.6.5"] }).kind, "local");
  assert.equal(versionNotice("1.7.1", { ...connected, nativeHostVersion: "1.10.0" }).kind, "extension");
  assert.equal(versionNotice("1.7.1", { ...connected, nativeHostVersion: "2.0.0", browserCompatible: true }), null);
  assert.equal(versionNotice("1.7.1", { ...connected, nativeHostVersion: null }).kind, "unknown");
  assert.equal(versionNotice("1.7.1", { ...connected, unknownClientVersion: true }).kind, "unknown");
  assert.equal(validVersion("unexpected version text"), null);
});

test("a store upgrade surfaces the compatible older host without warning about draining clients", () => {
  const status = { ...connected, browserCompatible: true, nativeHostVersion: "2.0.5", clientVersions: ["2.0.5"] };
  assert.equal(versionNotice("3.0.0", status).kind, "local");
  assert.equal(versionNotice("3.0.0", { ...status, clientVersions: ["2.0.5", "3.0.1"] }).kind, "local");
  assert.equal(versionNotice("3.0.0", { ...status, nativeHostVersion: "3.0.0" }), null);
});

test("snoozes expire and a different version pair immediately prompts again", () => {
  const status = { ...connected, nativeHostVersion: "1.6.5" };
  const notice = versionNotice("1.7.1", status);
  const reminder = { key: notice.key, until: Date.now() + 60000 };
  assert.equal(versionNotice("1.7.1", { ...status, versionReminder: reminder }).snoozed, true);
  assert.equal(versionNotice("1.7.1", { ...status, clientVersions: [], versionReminder: reminder }).snoozed, true);
  assert.equal(versionNotice("1.7.1", { ...status, clientVersions: ["1.6.5"], versionReminder: reminder }).snoozed, true);
  assert.equal(versionNotice("1.7.2", { ...status, versionReminder: reminder }).snoozed, false);
  assert.equal(versionNotice("1.7.1", { ...status, versionReminder: { ...reminder, until: 0 } }).snoozed, false);
});

test("the relay reports host and connected client versions and clears disconnected clients", async () => {
  const messages = [];
  const relay = new RpcRelay({ state: { nativeHostVersion: "1.7.1" }, extensionWriter: async (message) => { messages.push(message); }, onProfile() {}, localHandler: async () => ({}) });
  const socket = new EventEmitter();
  socket.write = (_buffer, callback) => callback();
  relay.addClient(socket);
  await relay.handleExtensionMessage({ method: "profile.hello", id: 1, params: { profileId: "fixture" } });
  assert.equal(messages.at(-1).result.nativeHostVersion, "1.7.1");
  await relay.handleClientMessage(socket, { method: "host.status", id: 2, clientVersion: "1.6.5" });
  assert.deepEqual(messages.at(-1).params.clientVersions, ["1.6.5"]);
  socket.emit("close");
  assert.deepEqual(messages.at(-1).params.clientVersions, []);
});
