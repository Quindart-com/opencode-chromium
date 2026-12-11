import { z } from "zod";
import { markBrowserClientUsed,startBrowserClientPresence } from "../../browser/client-identity.ts";
import { announceBrowserClient,resetBrowserClientConnections } from "../../browser/client.ts";
import { startHarnessControl } from "../../control/harness-control.ts";
import { createLogger } from "../../core/logging.ts";
import { createCoreRegistry,createMemoryRegistry } from "../../core/registry.ts";
import type { RuntimeOptions } from "../../core/runtime-types.ts";
import type { AgentBrowserRuntime } from "../../core/runtime.ts";
import { createAgentBrowserRuntime } from "../../core/runtime.ts";
import { agentInputSchema,dispatchBrowserTool,jsonSchemaFor } from "../../core/schema-adapters.ts";
import type { BrowserContext,RuntimeTool } from "../../core/tool-definition.ts";
import { responseMetadata as contractMetadata,PLUGIN_NAME,PLUGIN_VERSION } from "../../core/versions.ts";
import { memoryEnabledForServer } from "../../memory/config.ts";
import { record } from "../../shared/values.ts";
import { artifactResultText,collectImageContent,sanitizeImages } from "../image-content.ts";
import { trackRuntime } from "../runtime-activity.ts";



const IMAGE_EXTENSION_BY_MIME: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
type OpenCodeOptions = RuntimeOptions & { runtime?: AgentBrowserRuntime; memory?: boolean };
type NativeTool = ReturnType<typeof nativeTool>;
interface OpenCodeContext { runtime?: AgentBrowserRuntime; logger?: Pick<ReturnType<typeof createLogger>, "info">;
  tools?: { add?(name: string, tool: NativeTool): unknown | Promise<unknown> };
  tool?: { reload?(): unknown | Promise<unknown>; add?(name: string, tool: NativeTool): unknown | Promise<unknown>; transform?(input: (editor: ToolEditor) => unknown): unknown | Promise<unknown> };
  addTool?(name: string, tool: NativeTool): unknown | Promise<unknown>;
}

function imageAttachments(result: unknown, runtime: Pick<AgentBrowserRuntime, "artifacts">) {
  const attachments = collectImageContent(result, runtime?.artifacts, (mime, base64) => ({
    type: "file" as const,
    mime,
    filename: "screenshot." + (IMAGE_EXTENSION_BY_MIME[mime] ?? "png"),
    url: "data:" + mime + ";base64," + base64,
  }), true);
  return attachments.length ? attachments : undefined;
}

function sanitizeImagePayloads(value: unknown): unknown { return sanitizeImages(value, "attachment"); }

function concise(sanitized: unknown, args: unknown) {
  return artifactResultText(sanitized, 4096, "Read artifact.uri for the full result.", record(args).profile);
}

function executeTool(runtime: AgentBrowserRuntime, name: string, definition: RuntimeTool, args: unknown, context: BrowserContext, agent: string) {
  return trackRuntime(runtime).call(() => dispatchBrowserTool({ [name]: definition }, name, args, { ...context, agent }));
}

function nativeTool(name: string, definition: RuntimeTool, runtime: AgentBrowserRuntime) {
  const inputSchema = agentInputSchema(name, definition.inputSchema);
  return {
    id: name,
    name,
    description: definition.description,
    inputSchema,
    parameters: inputSchema,
    outputSchema: jsonSchemaFor(definition.outputSchema),
    annotations: definition.annotations,
    codemode: false,
    async execute(args: unknown, context: BrowserContext = {}) {
      markBrowserClientUsed();
      const result = await executeTool(runtime, name, definition, args, context, "opencode-v2");
      const structuredContent = sanitizeImagePayloads(result);
      const output = concise(structuredContent, args);
      return {
        output,
        content: [{ type: "text", text: output }],
        structuredContent,
        attachments: imageAttachments(result, runtime),
        ...contractMetadata(),
      };
    },
  };
}

function legacyTool(name: string, definition: RuntimeTool, runtime: AgentBrowserRuntime) {
  return {
    description: definition.description,
    args: definition.inputSchema instanceof z.ZodObject ? definition.inputSchema.shape : {},
    async execute(args: unknown, context: BrowserContext) {
      const result = await executeTool(runtime, name, definition, args, context, "opencode");
      return {
        title: typeof record(result).summary === "string" ? String(record(result).summary) : `Completed ${name}`,
        output: concise(sanitizeImagePayloads(result), args),
        attachments: imageAttachments(result, runtime),
        metadata: { ...contractMetadata(), tool: name, sessionId: record(result).sessionId ?? null },
      };
    },
  };
}

function createLegacyOpenCodeHooks(options: OpenCodeOptions = {}) {
  const runtime = options.runtime ?? createAgentBrowserRuntime(options);
  const registry = { ...createCoreRegistry(runtime), ...(options.memory ?? memoryEnabledForServer() ? createMemoryRegistry(runtime) : {}) };
  const tools = Object.fromEntries(Object.entries(registry).map(([name, definition]) => [name, legacyTool(name, definition, runtime)]));
  let disposed = false;
  return {
    tool: tools,
    async dispose() {
      if (disposed) return;
      disposed = true;
      trackRuntime(runtime).close();
      return runtime.close();
    },
    runtime,
    registry,
  };
}

type ToolEditor = { add(tool: { name: string; description: string; input: unknown; options: { codemode: boolean };
  execute(input: unknown, context: BrowserContext): Promise<unknown> }): unknown };

function editorTool(name: string, tool: NativeTool) {
  return { name, description: tool.description, input: tool.inputSchema, options: { codemode: tool.codemode },
    async execute(input: unknown, context: BrowserContext) { const result = await tool.execute(input, context); return { content: result.output, attachments: result.attachments }; } };
}

/** Registers every tool through the first supported context surface; returns a disposable registration when the host provides one. */
async function registerWithContext(ctx: OpenCodeContext, tools: Record<string, NativeTool>): Promise<{ dispose?(): unknown } | undefined> {
  const entries = Object.entries(tools);
  const add = typeof ctx?.tools?.add === "function" ? ctx.tools.add.bind(ctx.tools) : typeof ctx?.tool?.add === "function" ? ctx.tool.add.bind(ctx.tool) :
    typeof ctx?.addTool === "function" ? ctx.addTool.bind(ctx) : null;
  if (add) { for (const [name, tool] of entries) await add(name, tool); return undefined; }
  if (typeof ctx?.tool?.transform === "function") {
    // One transform adds every tool, so a single Registration owns them all.
    return await ctx.tool.transform((editor: ToolEditor) => { for (const [name, tool] of entries) editor.add(editorTool(name, tool)); }) as { dispose?(): unknown } | undefined;
  }
  throw new Error("This OpenCode context cannot register custom tools. Install the standard server plugin or configure the browser MCP server.");
}

export async function createOpenCodeSetup(ctx: OpenCodeContext = {}, options: OpenCodeOptions = {}) {
  const runtime = options.runtime ?? ctx.runtime ?? createAgentBrowserRuntime(options);
  const registry = { ...createCoreRegistry(runtime), ...(options.memory ?? memoryEnabledForServer() ? createMemoryRegistry(runtime) : {}) };
  const tools = Object.fromEntries(Object.entries(registry).map(([name, definition]) => [name, nativeTool(name, definition, runtime)]));
  const logger = options.logger ?? ctx.logger ?? createLogger({ name: PLUGIN_NAME, sink: process.stderr });
  const registration = await registerWithContext(ctx, tools);
  logger.info("OpenCode V2 browser tools registered", { plugin: PLUGIN_NAME, tools: Object.keys(tools) });
  trackRuntime(runtime);
  const stopPresence = startBrowserClientPresence("opencode", null, "plugin", announceBrowserClient);
  const control = await startHarnessControl({ harness: "opencode", version: PLUGIN_VERSION, idle: () => trackRuntime(runtime).reconnectIdle(),
    reload: async () => { resetBrowserClientConnections(); await announceBrowserClient(); await ctx.tool?.reload?.(); } }).catch(() => null);

  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    try { await registration?.dispose?.(); } catch { /* Best effort: the host may already have torn the registration down. */ }
    stopPresence();
    control?.close();
    trackRuntime(runtime).close();
    await runtime.close();
    logger.info("OpenCode V2 browser tools cleaned up", { plugin: PLUGIN_NAME });
  };
  cleanup.tools = tools;
  cleanup.registry = registry;
  cleanup.runtime = runtime;
  cleanup.dispose = cleanup;
  return cleanup;
}

const opencodeV2Plugin = Object.freeze({
  id: PLUGIN_NAME, name: PLUGIN_NAME, version: PLUGIN_VERSION,
  setup: createOpenCodeSetup, metadata: contractMetadata(),
});

async function opencodeBrowserPluginEntry(ctx: OpenCodeContext = {}, options: OpenCodeOptions = {}) {
  if (ctx?.tools?.add || ctx?.tool?.add || ctx?.addTool || ctx?.tool?.transform) {
    return createOpenCodeSetup(ctx, options);
  }
  return createLegacyOpenCodeHooks(options);
}

Object.assign(opencodeBrowserPluginEntry, {
  id: PLUGIN_NAME,
  version: PLUGIN_VERSION,
  setup: opencodeV2Plugin.setup,
  metadata: contractMetadata(),
  v2: opencodeV2Plugin,
});
Object.defineProperty(opencodeBrowserPluginEntry, "name", { value: PLUGIN_NAME, configurable: true });

export const opencodeBrowserPlugin = opencodeBrowserPluginEntry;
// Dual-shaped default export: OpenCode 1.x loads `server`, OpenCode 2.x loads `setup`.
export const opencodePluginModule = Object.freeze({
  id: PLUGIN_NAME,
  server: opencodeBrowserPluginEntry,
  setup: createOpenCodeSetup,
});
export { opencodeV2Plugin };
export default opencodePluginModule;
