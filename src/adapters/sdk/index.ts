import { createCoreRegistry,createMemoryRegistry } from "../../core/registry.ts";
import type { RuntimeOptions } from "../../core/runtime-types.ts";
import { createAgentBrowserRuntime,type AgentBrowserRuntime } from "../../core/runtime.ts";
import { dispatchBrowserTool,toolDefinitionsForDialect } from "../../core/schema-adapters.ts";
import type { BrowserContext } from "../../core/tool-definition.ts";

export function createBrowserAgent(options: RuntimeOptions & { runtime?: AgentBrowserRuntime; memory?: boolean } = {}) {
  const runtime = options.runtime ?? createAgentBrowserRuntime(options);
  const registry = { ...createCoreRegistry(runtime), ...(options.memory ? createMemoryRegistry(runtime) : {}) };
  return {
    runtime,
    registry,
    tools(dialect = "openai") {
      return toolDefinitionsForDialect(registry, dialect);
    },
    call(name: string, args: unknown, context?: BrowserContext) {
      return dispatchBrowserTool(registry, name, args, context);
    },
    close() {
      return runtime.close();
    },
  };
}

type AgentOptions = Parameters<typeof createBrowserAgent>[0];
export const anthropicTools = (options: AgentOptions = {}) => createBrowserAgent(options).tools("anthropic");
export const geminiTools = (options: AgentOptions = {}) => createBrowserAgent(options).tools("gemini");
export const mcpTools = (options: AgentOptions = {}) => createBrowserAgent(options).tools("mcp");
export const openAITools = (options: AgentOptions = {}) => createBrowserAgent(options).tools("openai");
