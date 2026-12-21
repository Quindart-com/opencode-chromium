# JavaScript SDK

Use the SDK to connect your own application to the local browser runtime. Complete [browser setup](../README.md#quick-start) before making browser calls, then install the package in your project.

```sh
npm install opencode-chromium
```

## List the tools and open a page

This example uses an ES module. Replace `Work` with the name shown under **Profiles** in your extension. The example reads the page, releases the browser session, and closes the local SDK client.

```js
import { createBrowserAgent } from "opencode-chromium/sdk";

const agent = createBrowserAgent();
const session = { profile: "Work", sessionId: "example-page" };
try {
  console.log(agent.tools("openai"));
  const result = await agent.call("browser_run", {
    ...session,
    tab: { mode: "new" },
    steps: [{ action: "navigate", url: "https://example.com" }],
    postObserve: { mode: "read" }
  });
  console.log(result);
} finally {
  try {
    await agent.call("browser_finalize", session);
  } finally {
    await agent.close();
  }
}
```

## Provider schemas

Pass `openai`, `anthropic`, `gemini`, or `mcp` to `agent.tools()` to generate the schema your client expects. The package also exports `openAITools`, `anthropicTools`, `geminiTools`, and `mcpTools`. Each accepts an existing runtime, for example `openAITools({ runtime: agent.runtime })`.

See [reading pages](mcp.md#reading-pages) for control references and [profiles and sessions](runtime-updates.md#profiles-and-sessions) for tab ownership.
