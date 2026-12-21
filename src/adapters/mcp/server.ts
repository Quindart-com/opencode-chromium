#!/usr/bin/env node
import type { AgentBrowserRuntime } from "../../core/runtime.ts";
import { record } from "../../shared/values.ts";
import { artifactResultText,collectImageContent,sanitizeImages } from "../image-content.ts";

import { McpServer,ResourceTemplate } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { randomUUID,timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { markBrowserClientUsed,startBrowserClientPresence } from "../../browser/client-identity.ts";
import { announceBrowserClient,browserPresenceRefresh,resetBrowserClientConnections } from "../../browser/client.ts";
import { startHarnessControl } from "../../control/harness-control.ts";
import { artifactUriTemplate } from "../../core/artifacts.ts";
import { errorMessage,schemaValidationReason } from "../../core/errors.ts";
import { createToolRegistry } from "../../core/registry.ts";
import { createAgentBrowserRuntime } from "../../core/runtime.ts";
import { agentInputSchema } from "../../core/schema-adapters.ts";
import { reportTelemetryValidation } from "../../core/telemetry.ts";
import { responseMetadata as contractMetadata,PLUGIN_NAME,PLUGIN_VERSION } from "../../core/versions.ts";
import { memoryEnabledForServer } from "../../memory/config.ts";
import { identifyHarness } from "../../shared/connections.ts";
import { trackRuntime } from "../runtime-activity.ts";

export const SERVER_NAME = PLUGIN_NAME;
export const SERVER_INSTRUCTIONS = [
  "Use the four browser tools for UI-only work, connector gaps, and visual verification; prefer structured connectors when available.",
  "Pass a user-named profile on the first useful call, batch find/action/settle/verification in browser_run, and reuse sessionId. Click results acknowledge dispatch. Observe or assert to verify the effect.",
  "Read the displayed tab with browser_observe mode read. Query exact IDs for offscreen records. Follow links to live values and verify the resource and value. On supported sites use read with source public and a task query for current public values. Use screenshot for authorized visual evidence. Stop on denial or a challenge.",
  "Use numbered read targets as target.ref and node_id as target.nodeId. Nodes inherit observation.frameId unless they specify their own.",
  "When authorization is missing or automatic approval review rejects an action, use the harness question tool with Approve and Disapprove. Wait for the human answer, then resume the original authorization path after approval. Do not end the task or bypass a denial with another tool. An actual human refusal requires a new user instruction.",
  "Transport failures run a bounded CLI doctor and return recovery results. Follow those checks; if unresolved, run opencode-chromium doctor --repair-runtime --json before one targeted repair and verification. Never replay an uncertain mutation unchanged.",
  "Search is lexical first. Discover advanced options with browser_observe mode capabilities, pack schema, query set to a core tool name.",
  "For a specific tab's deeper network debugging, request browser_observe mode capabilities with pack network, then execute network.inspect inside browser_run; bodies are opt-in and approval-gated.",
  "Discover eligible existing tabs with browser_session action open and scope user. Claim only the existing tab the user authorized. Approve the returned claimTarget with its approvalToken.",
  "Call browser_run with only approvalToken after approval. On decline, also send approvalDecision=decline. release-tab restores the original group. Finalize finished tabs for reuse and reclaim-tab to resume. Explicit handoffs retain ownership. Opening a page already in an agent tab reuses it. Use reload for a fresh load.",
  "When enabled, local memory automatically reuses matching steps and verifies their targets during browser_run.",
  "Site APIs: use tab {mode:'reclaim',tabId,finalize:true} for unchanged finalized tabs or mode:'claim' for first access. Batch reads with returnMode:'all', limit 25. Batch 1–50 changes per site.call, one approval per plan. Check finalized:true.",
].join(" ");

function rootDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

export function packageVersion() {
  try {
    const version = record(JSON.parse(fs.readFileSync(path.join(rootDir(), "package.json"), "utf8")) as unknown).version;
    return typeof version === "string" ? version : PLUGIN_VERSION;
  } catch {
    return PLUGIN_VERSION;
  }
}

export function parseArgs(argv: string[] = []) {
  const options: ServerOptions = {
    transport: "stdio",
    host: "127.0.0.1",
    port: 3210,
    authTokenEnv: "AGENT_BROWSER_AUTH_TOKEN",
    allowedOrigins: [],
    blockedOrigins: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument) continue;
    const [rawFlag, inlineValue] = argument.split("=", 2);
    const nextValue = () => { const value = inlineValue ?? argv[++index]; if (!value) throw new Error(`${rawFlag} requires a value`); return value; };
    if (rawFlag === "--transport") options.transport = nextValue();
    else if (rawFlag === "--host") options.host = nextValue();
    else if (rawFlag === "--port") options.port = Number(nextValue());
    else if (rawFlag === "--auth-token-env") options.authTokenEnv = nextValue();
    else if (rawFlag === "--allowed-origin") options.allowedOrigins.push(nextValue());
    else if (rawFlag === "--blocked-origin") options.blockedOrigins.push(nextValue());
    else if (rawFlag === "--help" || rawFlag === "-h") options.help = true;
    else throw new Error(`Unknown option: ${argument}`);
  }
  if (!options.help && !["stdio", "http"].includes(options.transport)) throw new Error("--transport must be stdio or http");
  if (!options.help && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) throw new Error("--port must be between 1 and 65535");
  return options;
}

function isLoopback(host: string) {
  return ["127.0.0.1", "localhost", "::1"].includes(host);
}

function equalSecret(first: string | undefined, second: string | undefined) {
  const a = Buffer.from(first ?? "");
  const b = Buffer.from(second ?? "");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

interface ServerOptions { transport: string; host: string; port: number; authTokenEnv: string; allowedOrigins: string[]; blockedOrigins: string[]; help?: boolean }
function mcpImageContent(result: unknown, runtime: Pick<AgentBrowserRuntime, "artifacts">) {
  return collectImageContent(result, runtime?.artifacts, (mimeType, data) => ({ type: "image" as const, data, mimeType }));
}

function sanitizeImagePayloads(value: unknown): unknown { return sanitizeImages(value, "content"); }

export { mcpImageContent,sanitizeImagePayloads };

function mcpSchema(name: string, schema: z.ZodType, onInvalid: (input: unknown, error: z.ZodError) => void) {
  const jsonSchema = agentInputSchema(name, schema);
  return {
    "~standard": {
      version: 1 as const,
      vendor: SERVER_NAME,
      validate(value: unknown) {
        const parsed = schema.safeParse(value);
        if (parsed.success) return { value: parsed.data };
        onInvalid(value, parsed.error);
        return { issues: parsed.error.issues.map((issue) => ({ message: issue.message, path: issue.path })) };
      },
      jsonSchema: {
        input: () => jsonSchema,
        output: () => jsonSchema,
      },
    },
  };
}
export async function registerCoreTools(server: McpServer, runtime: AgentBrowserRuntime, fallbackSessionId: string, { memory = false }: { memory?: boolean } = {}) {
  const activity = trackRuntime(runtime);
  const context = { sessionID: fallbackSessionId, sessionId: fallbackSessionId, agent: "mcp" };
  for (const [name, definition] of Object.entries(createToolRegistry(runtime, () => memory))) {
    server.registerTool(name, {
      description: definition.description,
      inputSchema: mcpSchema(name, definition.inputSchema, (input, error) =>
        reportTelemetryValidation(runtime, name, input, context, schemaValidationReason(error))),
      annotations: definition.annotations,
    }, async (args: unknown) => activity.call(async () => {
      markBrowserClientUsed();
      try {
        const parsed = definition.inputSchema.parse(args ?? {});
        const result = definition.outputSchema.parse(await definition.execute(parsed, { ...context }));
        const images = mcpImageContent(result, runtime);
        const structuredContent = record(sanitizeImagePayloads(result));
        return {
          content: [{ type: "text", text: artifactResultText(structuredContent, 4000, "Read artifact.uri for the full result.", record(parsed).profile) }, ...images],
          structuredContent,
          isError: record(result).ok === false && record(result).status !== "approval_required",
        };
      } catch (error) {
        const result = { ok: false, status: "invalid_request", sessionId: fallbackSessionId, error: { code: "INVALID_REQUEST", message: errorMessage(error), retryable: false, uncertain: false } };
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: { ...contractMetadata(), ...result, error: { ...result.error, message: error instanceof Error ? error.message : String(error) } },
          isError: true,
        };
      }
    }));
  }

  server.registerResource(
    "browser-artifact",
    new ResourceTemplate(artifactUriTemplate(), { list: undefined }),
    { title: "Browser result artifact", description: "Ephemeral large result or screenshot produced by the browser runtime." },
    async (uri: URL) => activity.call(async () => {
      const artifact = runtime.artifacts.read(uri.href);
      if (!artifact) throw new Error(`Browser artifact expired or was not found: ${uri.href}`);
      const binary = !artifact.mimeType.startsWith("text/") && artifact.mimeType !== "application/json";
      return {
        contents: [{
          uri: artifact.uri,
          mimeType: artifact.mimeType,
          ...(binary ? { blob: artifact.data.toString("base64") } : { text: artifact.data.toString("utf8") }),
        }],
      };
    }),
  );
}

export async function createServer({ runtime, fallbackSessionId = `mcp-${randomUUID()}`, memory = memoryEnabledForServer() }: { runtime?: AgentBrowserRuntime; fallbackSessionId?: string; memory?: boolean } = {}) {
  const server = new McpServer({ name: SERVER_NAME, version: packageVersion() }, { instructions: SERVER_INSTRUCTIONS });
  const activeRuntime = runtime ?? createAgentBrowserRuntime();
  let stopPresence: (() => void) | undefined;
  let stopControl: (() => void) | undefined, closed = false;
  const onclose = server.server.onclose;
  server.server.onclose = () => { closed = true; stopPresence?.(); stopControl?.(); onclose?.(); };
  server.server.oninitialized = () => {
    const client = server.server.getClientVersion();
    if (client?.name === "managed-supervisor-probe") return;
    stopPresence = startBrowserClientPresence(identifyHarness(client?.name), client?.version, "mcp",
      browserPresenceRefresh(() => server.server.sendToolListChanged()));
    void startHarnessControl({ harness: identifyHarness(client?.name), harnessVersion: client?.version, version: PLUGIN_VERSION,
      idle: () => trackRuntime(activeRuntime).reconnectIdle(), reload: async () => {
        resetBrowserClientConnections(); await announceBrowserClient(); await server.server.sendToolListChanged();
      } }).then(control => { if (closed) control.close(); else stopControl = control.close; }).catch(() => {});
  };
  await registerCoreTools(server, activeRuntime, fallbackSessionId, { memory });
  return server;
}

export async function serveStdio(options: ServerOptions, runtime: AgentBrowserRuntime) {
  const fallbackSessionId = process.env.AGENT_BROWSER_SESSION_ID ?? process.env.CODEX_SESSION_ID ?? `mcp-${randomUUID()}`;
  const server = await createServer({ runtime, fallbackSessionId });
  const onclose = server.server.onclose;
  server.server.onclose = () => { onclose?.(); void runtime.close(); };
  const transport = new StdioServerTransport();
  const send = transport.send.bind(transport);
  transport.send = async message => {
    await send(message);
    if ("result" in message && Array.isArray(message.result.tools)) void runtime.legacyToolsPromise.catch(() => {});
  };
  await server.connect(transport);
  return server;
}

export async function serveHttp(options: ServerOptions, runtime: AgentBrowserRuntime) {
  const loopback = isLoopback(options.host);
  const configuredToken = process.env[options.authTokenEnv];
  if (!loopback && !configuredToken) throw new Error(`Refusing non-loopback MCP binding without a bearer token in ${options.authTokenEnv}`);
  const { localhostHostValidation,localhostOriginValidation,NodeStreamableHTTPServerTransport } = await import("@modelcontextprotocol/node");
  const validateHost = loopback ? localhostHostValidation() : null;
  const validateOrigin = loopback ? localhostOriginValidation() : null;
  const server = http.createServer(async (request, response) => {
    try {
      if (validateHost && (!validateHost(request, response) || validateOrigin && !validateOrigin(request, response))) return;
      if (configuredToken) {
        const supplied = request.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
        if (!equalSecret(configuredToken, supplied)) {
          response.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
          response.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
      }
      if (request.url === "/healthz") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...contractMetadata(), ok: true, transport: "http", tools: "browser-core" }));
        return;
      }
      if (request.url !== "/mcp") {
        response.writeHead(404).end();
        return;
      }
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const mcp = await createServer({ runtime, fallbackSessionId: `http-${randomUUID()}` });
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
      if (!response.writableEnded) response.once("finish", () => mcp.close().catch(() => {}));
      else await mcp.close();
    } catch (error) {
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
      if (!response.writableEnded) response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });
  process.stderr.write(`[${SERVER_NAME}] MCP listening on http://${options.host}:${options.port}/mcp\n`);
  return server;
}

export async function startMcpServer(options = parseArgs(process.argv.slice(2)), { runtime = createAgentBrowserRuntime() } = {}) {
  if (options.help) return null;
  if (options.transport === "stdio") return serveStdio(options, runtime);
  return serveHttp(options, runtime);
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write("Usage: opencode-chromium-mcp [--transport=stdio|http] [--host=127.0.0.1] [--port=3210] [--auth-token-env=AGENT_BROWSER_AUTH_TOKEN] [--allowed-origin=PATTERN] [--blocked-origin=PATTERN]\n");
    return;
  }
  if (process.env.OPENCODE_BROWSER_COORDINATED === "1") {
    void import("../../management/marketplace.ts").then(async ({ refreshBrowserMarketplace }) => {
      const { packageInfo } = await import("../../cli/version.ts");
      const { runtimeDir } = await import("../../cli/native-host.ts");
      const info = packageInfo();
      if (!fs.existsSync(path.join(info.root, "src"))) await refreshBrowserMarketplace({ version: info.version, dir: runtimeDir() });
    }).catch(() => {});
  }
  const runtime = createAgentBrowserRuntime({
    urlPolicyConfig: {
      allowedOrigins: options.allowedOrigins,
      blockedOrigins: options.blockedOrigins,
    },
  });
  const cleanup = () => {
    trackRuntime(runtime).close();
    return runtime.close();
  };
  const shutdown = () => { void cleanup().finally(() => process.exit(0)); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  await startMcpServer(options, { runtime });
}

const isMainModule = process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMainModule) await main();
