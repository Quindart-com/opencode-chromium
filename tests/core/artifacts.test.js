import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { ArtifactStore, artifactUriTemplate } from "../../src/core/artifacts.ts";

test("artifact store returns URI metadata and reads content", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-browser-artifacts-test-"));
  const store = new ArtifactStore({ root, ttlMs: 60_000 });
  try {
    const meta = store.create({ sessionId: "session/a", mimeType: "application/json", data: { ok: true }, label: "result" });
    assert.match(meta.uri, /^browser:\/\/sessions\/session%2Fa\/artifacts\//);
    assert.equal("filePath" in meta, false);
    const directory = path.join(root, "session_a");
    const file = path.join(directory, fs.readdirSync(directory)[0]);
    const ciphertext = fs.readFileSync(file);
    assert.equal(ciphertext.includes(Buffer.from('"ok": true')), false);
    for (const reference of [meta.uri, meta.artifactId]) {
      assert.equal(store.read(reference, { sessionId: "other" }), null);
    }
    assert.equal(store.read(meta.uri.replace("session%2Fa", "other"), { sessionId: "session/a" }), null);
    assert.deepEqual(JSON.parse(store.read(meta.uri, { sessionId: "session/a" }).data.toString("utf8")), { ok: true });
    ciphertext[ciphertext.length - 1] ^= 1;
    fs.writeFileSync(file, ciphertext);
    assert.throws(() => store.read(meta.uri));
    assert.equal(artifactUriTemplate(), "browser://sessions/{sessionId}/artifacts/{artifactId}");
  } finally {
    store.close();
  }
});

test("artifact store enforces its byte budget", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-browser-artifacts-budget-"));
  const store = new ArtifactStore({ root, ttlMs: 60_000, maxBytes: 5 });
  try {
    const first = store.create({ sessionId: "s", data: "12345", mimeType: "text/plain" });
    const second = store.create({ sessionId: "s", data: "67890", mimeType: "text/plain" });
    assert.equal(store.read(first.uri), null);
    assert.equal(store.read(second.uri).data.toString(), "67890");
    assert.throws(() => store.create({ sessionId: "s", data: "123456" }), { code: "ARTIFACT_TOO_LARGE" });
    assert.equal(store.read(second.uri).data.toString(), "67890");
  } finally {
    store.close();
  }
});

test("artifact lookup reports malformed and expired references without exposing another session", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-browser-artifacts-lookup-"));
  const store = new ArtifactStore({ root, ttlMs: 0 });
  try {
    const own = store.create({ sessionId: "owner", data: "expired" });
    let missing;
    assert.throws(() => store.require("unknown-artifact", { sessionId: "caller" }), error => {
      missing = error.message;
      return error.code === "ARTIFACT_UNAVAILABLE";
    });
    for (const identifier of [own.uri, own.artifactId]) {
      assert.throws(() => store.require(identifier, { sessionId: "caller" }), { code: "ARTIFACT_UNAVAILABLE", message: missing });
    }
    assert.throws(() => store.require(own.uri, { sessionId: "owner" }), { code: "ARTIFACT_EXPIRED" });
    const malformed = "browser://sessions/%GG/artifacts/example";
    assert.equal(store.read(malformed), null);
    assert.throws(() => store.require(malformed, { sessionId: "owner" }), { code: "INVALID_REQUEST" });
  } finally {
    store.close();
  }
});

test("artifact cleanup never removes untracked files from a configured root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-browser-artifacts-shared-"));
  const unrelated = path.join(root, "keep.txt");
  fs.writeFileSync(unrelated, "user data");
  const store = new ArtifactStore({ root });
  store.create({ sessionId: "s", data: "temporary", mimeType: "text/plain" });
  store.close();
  assert.equal(fs.readFileSync(unrelated, "utf8"), "user data");
  fs.rmSync(root, { recursive: true, force: true });
});
