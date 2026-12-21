import assert from "node:assert/strict";
import { test } from "bun:test";
import { createBrowserAgent } from "../../src/adapters/sdk/index.ts";
import { anthropicTools,geminiTools,mcpTools,openAITools } from "../../src/adapters/sdk/index.ts";
import plugin, { createOpenCodeSetup } from "../../src/adapters/opencode/index.ts";
import { SERVER_NAME, SERVER_INSTRUCTIONS, parseArgs } from "../../src/adapters/mcp/server.ts";

const canonicalTools = ["browser_run", "browser_observe", "browser_session", "browser_finalize"];

// Adapter surface tests must not depend on the host machine's action-memory state.
process.env.OPENCODE_BROWSER_MEMORY = "0";

test("all schema adapters expose exactly the four canonical tools", () => {
  const agent = createBrowserAgent();
  try {
    for (const [dialect, factory] of Object.entries({ mcp: mcpTools, openai: openAITools, anthropic: anthropicTools, gemini: geminiTools })) {
      const tools = agent.tools(dialect);
      assert.deepEqual(tools.map(tool => tool.name), canonicalTools, dialect);
      assert.deepEqual(factory({ runtime: agent.runtime }).map(tool => tool.name), canonicalTools, dialect);
    }
  } finally {
    agent.close();
  }
});

test("each legacy OpenCode setup registers all tools after the previous setup is disposed", async () => {
  const registered = [];
  const context = { tools: { add: async (name, definition) => registered.push({ name, definition }) }, logger: { info() {} } };
  const first = await createOpenCodeSetup(context);
  await first();
  const second = await createOpenCodeSetup(context);
  try {
    assert.deepEqual(registered.map(tool => tool.name), [...canonicalTools, ...canonicalTools]);
    assert.ok(registered.every(({ definition }) => definition.codemode === false));
  } finally {
    await second();
  }
});

test("native OpenCode 1.18 module loading exposes the four core tools", async () => {
  const hooks = await plugin.server({});
  try {
    assert.equal(plugin.id, "opencode-browser-plugin");
    assert.deepEqual(Object.keys(hooks.tool ?? {}), canonicalTools);
  } finally {
    await hooks.dispose();
  }
});

test("OpenCode V2 registers and runs tools via one editor transform and disposes it on cleanup", async () => {
  const registered = [];
  let transforms = 0;
  let disposed = 0;
  const cleanup = await plugin.setup({
    tool: { transform: async callback => {
      transforms++;
      callback({ add: tool => registered.push(tool) });
      return { dispose: async () => { disposed++; } };
    } },
    logger: { info() {} },
  }, { memory: false });
  try {
    assert.equal(transforms, 1);
    assert.deepEqual(registered.map(tool => tool.name), canonicalTools);
    assert.ok(registered.every(tool => tool.options.codemode === false));
    const response = await registered.find(tool => tool.name === "browser_observe").execute({ mode: "capabilities" }, { sessionId: "fixture" });
    assert.equal(JSON.parse(response.content).ok, true);
  } finally { await cleanup(); }
  assert.equal(disposed, 1);
});

test("MCP options and instructions are provider-neutral", () => {
  assert.equal(SERVER_NAME, "opencode-browser-plugin");
  assert.match(SERVER_INSTRUCTIONS, /browser_run/);
  assert.deepEqual(parseArgs(["--transport=http", "--port=4321"]), { transport: "http", host: "127.0.0.1", port: 4321, authTokenEnv: "AGENT_BROWSER_AUTH_TOKEN", allowedOrigins: [], blockedOrigins: [] });
});

test("advanced parameters remain available on demand through the four-tool interface", async () => {
  const agent = createBrowserAgent();
  try {
    const listing = agent.tools("mcp").find(t => t.name === "browser_observe");
    assert.equal(listing.inputSchema.properties.searchStrategy, undefined);
    assert.ok(listing.inputSchema.properties.source);
    const result = await agent.runtime.observe({ mode: "capabilities", pack: "schema", query: "browser_observe" });
    const full = result.result?.inputSchema ?? JSON.parse(agent.runtime.artifacts.read(result.artifact.uri, { sessionId: result.sessionId }).data.toString()).result.inputSchema;
    assert.ok(full.properties.searchStrategy);
  } finally { agent.close(); }
});
