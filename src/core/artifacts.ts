import { createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrowserRuntimeError,errorProperties } from "./errors.ts";

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const URI_PREFIX = "browser://sessions/";

function artifactReference(identifier: string) {
  const value = String(identifier ?? "").trim();
  if (!value.startsWith("browser://")) return { id: value, sessionId: null };
  const match = /^browser:\/\/sessions\/([^/?#]+)\/artifacts\/([^/?#]+)$/.exec(value);
  if (!match) return null;
  try {
    return { id: decodeURIComponent(match[2]!), sessionId: decodeURIComponent(match[1]!) };
  } catch {
    return null;
  }
}

function safeSegment(value: string) {
  return String(value ?? "default").replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 128) || "default";
}

function defaultArtifactRoot() {
  const configured = process.env.AGENT_BROWSER_ARTIFACT_DIR ?? process.env.OPENCODE_BROWSER_ARTIFACT_DIR;
  if (configured) return path.resolve(configured);
  return path.join(os.tmpdir(), "opencode-browser-plugin-artifacts", String(process.pid));
}

function extensionForMime(mimeType: string) {
  if (mimeType === "image/png") return ".png";
  if (mimeType === "image/jpeg") return ".jpg";
  if (mimeType === "image/webp") return ".webp";
  if (mimeType === "application/json") return ".json";
  if (mimeType?.startsWith("text/")) return ".txt";
  return ".bin";
}

export interface ArtifactMetadata {
  artifactId: string; sessionId: string; uri: string; mimeType: string; label: string;
  size: number; sha256: string; createdAt: string; expiresAt: string;
}
interface StoredArtifact extends ArtifactMetadata { filePath: string }

export class ArtifactStore {
  readonly root: string;
  readonly ttlMs: number;
  readonly maxBytes: number;
  readonly metadata: Map<string, StoredArtifact>;
  readonly #key = randomBytes(32);

  constructor({ root = defaultArtifactRoot(), ttlMs = DEFAULT_TTL_MS, maxBytes = DEFAULT_MAX_BYTES } = {}) {
    this.root = root;
    this.ttlMs = ttlMs;
    this.maxBytes = maxBytes;
    this.metadata = new Map();
  }

  create({ sessionId, mimeType = "application/json", data, label = "artifact" }: { sessionId: string; mimeType?: string; data: unknown; label?: string }): ArtifactMetadata {
    this.cleanupExpired();
    const id = randomUUID();
    const safeSession = safeSegment(sessionId);
    const directory = path.join(this.root, safeSession);

    const buffer = Buffer.isBuffer(data)
      ? data
      : Buffer.from(typeof data === "string" ? data : JSON.stringify(data, null, 2), "utf8");
    if (buffer.length > this.maxBytes) {
      throw new BrowserRuntimeError("Artifact exceeds the local storage budget. Request a smaller result.", { code: "ARTIFACT_TOO_LARGE" });
    }
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, `${safeSegment(label)}-${id}${extensionForMime(mimeType)}`);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(Buffer.from(id));
    const encrypted = Buffer.concat([cipher.update(buffer), cipher.final()]);
    fs.writeFileSync(filePath, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]), { mode: 0o600, flag: "wx" });

    const createdAt = Date.now();
    const meta = {
      artifactId: id,
      sessionId: String(sessionId),
      uri: `${URI_PREFIX}${encodeURIComponent(String(sessionId))}/artifacts/${id}`,
      mimeType,
      label: safeSegment(label),
      size: buffer.length,
      sha256: createHash("sha256").update(buffer).digest("hex"),
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + this.ttlMs).toISOString(),
      filePath,
    };
    this.metadata.set(id, meta);
    this.#enforceLimit();
    return this.publicMetadata(meta);
  }

  publicMetadata(meta: StoredArtifact): ArtifactMetadata {
    const { filePath: _filePath, ...value } = meta;
    return value;
  }

  read(identifier: string, { sessionId }: { sessionId?: string } = {}) {
    return this.#read(identifier, sessionId, false);
  }

  require(identifier: string, { sessionId }: { sessionId: string }) {
    return this.#read(identifier, sessionId, true)!;
  }

  idFromIdentifier(identifier: string) {
    return artifactReference(identifier)?.id ?? String(identifier ?? "");
  }

  sessionIdFromIdentifier(identifier: string) {
    return artifactReference(identifier)?.sessionId ?? null;
  }

  #read(identifier: string, sessionId: string | undefined, required: boolean) {
    const fail = (code: string, message: string) => {
      if (required) throw new BrowserRuntimeError(message, { code });
      return null;
    };
    const unavailable = () => fail("ARTIFACT_UNAVAILABLE", "Artifact is unavailable in this browser session. Use an artifact URI from a recent result in this session or recreate the result.");
    const reference = artifactReference(identifier);
    if (!reference) return fail("INVALID_REQUEST", "Use the complete browser artifact URI or artifact ID from the result.");
    const { id, sessionId: uriSessionId } = reference;
    if (!id) return fail("INVALID_REQUEST", "An artifact URI or artifact ID is required. Use the one returned by the producing operation.");
    const meta = this.metadata.get(id);
    if (!meta || (uriSessionId !== null && meta.sessionId !== uriSessionId) ||
        (sessionId !== undefined && meta.sessionId !== sessionId)) return unavailable();
    if (Date.parse(meta.expiresAt) <= Date.now()) {
      this.#delete(meta);
      return fail("ARTIFACT_EXPIRED", "Artifact expired. Recreate the result to get a fresh artifact.");
    }
    try {
      const stored = fs.readFileSync(meta.filePath);
      const decipher = createDecipheriv("aes-256-gcm", this.#key, stored.subarray(0, 12));
      decipher.setAAD(Buffer.from(id));
      decipher.setAuthTag(stored.subarray(12, 28));
      const data = Buffer.concat([decipher.update(stored.subarray(28)), decipher.final()]);
      return { ...this.publicMetadata(meta), data };
    } catch (error) {
      if (errorProperties(error).code === "ENOENT") {
        this.metadata.delete(id);
        return unavailable();
      }
      throw new BrowserRuntimeError("Stored artifact could not be read. Recreate the result.", { code: "ARTIFACT_READ_FAILED", cause: error });
    }
  }

  cleanupSession(sessionId: string) {
    for (const meta of [...this.metadata.values()]) {
      if (meta.sessionId === String(sessionId)) this.#delete(meta);
    }
  }

  cleanupExpired() {
    const now = Date.now();
    for (const meta of [...this.metadata.values()]) {
      if (Date.parse(meta.expiresAt) <= now || !fs.existsSync(meta.filePath)) this.#delete(meta);
    }
  }

  close() {
    for (const meta of [...this.metadata.values()]) this.#delete(meta);
    if (!fs.existsSync(this.root)) return;
    try {
      for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          fs.rmdirSync(path.join(this.root, entry.name));
        } catch {
          // Never remove an artifact directory that contains untracked files.
        }
      }
      fs.rmdirSync(this.root);
    } catch {
      // A configured root may be shared or contain user files. Leave it intact.
    }
  }

  #delete(meta: StoredArtifact) {
    this.metadata.delete(meta.artifactId);
    try {
      fs.unlinkSync(meta.filePath);
    } catch (error) {
      if (errorProperties(error).code !== "ENOENT") throw error;
    }
  }

  #enforceLimit() {
    const entries = [...this.metadata.values()].sort((first, second) => Date.parse(first.createdAt) - Date.parse(second.createdAt));
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of entries) {
      if (total <= this.maxBytes) break;
      total -= entry.size;
      this.#delete(entry);
    }
  }
}

export function artifactUriTemplate() {
  return `${URI_PREFIX}{sessionId}/artifacts/{artifactId}`;
}
