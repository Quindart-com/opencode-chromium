import { z } from "zod";
import type { BrowserOperation } from "../browser/operation-definition.ts";
import {
  NETWORK_INSPECT_ARGS,
  NETWORK_INSPECT_MANIFEST,
  NETWORK_INSPECT_SCHEMA,
} from "./network-capability.ts";
import type { BrowserContext } from "./tool-definition.ts";

function inputSchemaFor(required: string[] = []) {
  const requiredValue = z.custom((value) => value !== undefined, { message: "Required" });
  return z.object(Object.fromEntries(required.map((field) => [field, requiredValue]))).passthrough();
}

const PACKS: Record<string, { description: string; capabilities: string[] }> = {
  site: {description:"Discover, test and reuse named page operations, or use verified public reads.",capabilities:["site.discover","site.test","site.save","site.call","site.share","site.page","site.design","site.publish","site.resolve","site.invokeRead","site.generationJob","site.propose","site.submission"]},
  core: {
    description: "Navigate, find, interact, assert, and observe a controlled browser.",
    capabilities: ["navigation.navigate", "navigation.reload", "forms.fill", "forms.type", "events.read"],
  },
  navigation: {
    description: "Navigation and tab movement capabilities.",
    capabilities: ["navigation.navigate", "navigation.reload", "navigation.back", "navigation.forward"],
  },
  forms: {
    description: "Form, keyboard, and selection capabilities.",
    capabilities: ["forms.fill", "forms.replaceText", "forms.fillForm", "forms.type", "forms.press", "forms.select"],
  },
  visual: {
    description: "DOM-first visual maps and screenshot artifacts.",
    capabilities: ["visual.map", "visual.screenshot", "visual.capture", "visual.diff"],
  },
  downloads: {
    description: "Read and clear browser download lifecycle events.",
    capabilities: ["downloads.events", "downloads.clear"],
  },
  events: {
    description: "Read projected console and network events.",
    capabilities: ["events.console", "events.network", "events.clear"],
  },
  network: {
    description: "Deep, tab-scoped request and response inspection with bounded redacted detail.",
    capabilities: ["network.inspect"],
  },
  clipboard: {
    description: "Read or write controlled-tab clipboard text after approval.",
    capabilities: ["clipboard.read", "clipboard.write"],
  },
  uploads: {
    description: "Set controlled file inputs after approval.",
    capabilities: ["uploads.setFileInput"],
  },
  diagnostics: {
    description: "Inspect profiles, tabs, capabilities, and raw CDP diagnostics.",
    capabilities: ["diagnostics.profiles", "diagnostics.tabs", "diagnostics.cdp"],
  },
  advanced: {
    description: "Advanced browser primitives available on explicit request.",
    capabilities: ["advanced.drag", "advanced.domSnapshot", "advanced.inspect", "advanced.locator", "frames.list", "frames.inspect"],
  },
  webmcp: { description: "Bounded discovery of untrusted website tools; discovery does not authorize or execute actions.", capabilities: ["webmcp.discover"] },
  legacy: {
    description: "All 49 granular browser operations for compatibility and regression testing.",
    capabilities: [],
  },
};

interface BuiltIn { operation: string; safety: string; required: string[]; description?: string; schema?: z.ZodType; args?: z.ZodRawShape; example?: Record<string, unknown>; manifest?: object }
export interface Capability { name: string; version: string; description: string; safety: string; required: string[]; inputSchema: z.ZodType; example: Record<string, unknown>; manifest?: object; execute(input: unknown, context?: BrowserContext): Promise<unknown> }
const BUILT_INS: Record<string, BuiltIn> = {
  "site.discover": {operation:"browser_site_discover",safety:"read",required:["tabId"],description:"List saved operations without scanning. For new sites or inspect:true, return selectors and a handle. Use localOnly:true for drafts and within for a sample row.",example:{tabId:"<tabId>",localOnly:true}},
  "site.test": {operation:"browser_site_test",safety:"read",required:["tabId","operation"],description:"Test list, one or count locally. validateOnly:true returns counts and sharing issues without page values. Use tags, classes, [role=row], [data-testid=\"card\"] or :self. Count takes columns:[]; optional:true allows absent cells.",example:{tabId:"<tabId>",operation:{name:"listItems",mode:"list",rows:"tr.item",columns:[{name:"title",select:".title"}]},validateOnly:true}},
  "site.save": {operation:"browser_site_save",safety:"write",required:["tabId","handle","operations"],description:"Verify and merge named operations locally using a localOnly discovery handle. No upload."},
  "site.call": {operation:"browser_site_call",safety:"read",required:["tabId","name"],description:"Run a saved operation on loaded rows. Optional params: query, field and equals, offset, limit (1-25). Use localOnly:true for local drafts.",example:{tabId:"<tabId>",name:"listItems",localOnly:true,params:{query:"sample",limit:5}}},
  "site.share": {operation:"browser_site_share",safety:"write",required:["tabId","handle","operations"],description:"Publish locally verified definitions with a shared discovery handle. Site APIs opt-in covers submission. Use common words for names and selectors without IDs or account names. You can update what this profile published. Changes to others' recipes need confirmation."},
  "site.page": {operation:"browser_site_page",safety:"read",required:["tabId"],description:"Apply the older single-record mapping on this tab."},
  "site.design": {operation:"browser_site_design",safety:"read",required:["tabId"],description:"Get the site's current and pending community recipes, allowed fields, available page sources and a short-lived handle. Reuse the current recipe when possible."},
  "site.publish": {operation:"browser_site_publish",safety:"write",required:["tabId","handle","fields"],description:"Publish a complete field/source mapping from site.design. You can update what this profile published. Other changes need matching confirmation from a second installation. Never send page values.",example:{tabId:"<tabId>",handle:"<handle>",fields:[{field:"title",source:"heading"}]}},
  "site.generationJob": {operation:"browser_site_generation_job",safety:"read",required:["tabId"],description:"Get the controlled public site's ranked generation job. Use the approved operation, field and alias choices to design a public read."},
  "site.propose": {operation:"browser_site_propose",safety:"write",required:["tabId","handle","proposals"],description:"Submit your design from site.generationJob for independent verification and registration. Proposals use only offered operation IDs, fields and aliases."},
  "site.submission": {operation:"browser_site_submission",safety:"write",required:["tabId"],description:"Resume a queued site API submission or retrieve its receipt after a disconnect."},
  "site.resolve": {operation:"browser_site_resolve",safety:"read",required:["tabId","task"],description:"Find verified public API reads for the current site. Pass a short task."},
  "site.invokeRead": {operation:"browser_site_read",safety:"read",required:["tabId"],description:"Read the controlled tab's public resource. Pass a short task or a handle from site.resolve."},
  "navigation.navigate": { operation: "browser_navigate", safety: "read", required: ["tabId", "url"], example: { url: "https://example.com" } },
  "navigation.reload": { operation: "browser_reload", safety: "read", required: ["tabId"] },
  "navigation.back": { operation: "browser_back", safety: "read", required: ["tabId"] },
  "navigation.forward": { operation: "browser_forward", safety: "read", required: ["tabId"] },
  "forms.fill": { operation: "browser_locator_fill", safety: "write", required: ["tabId", "selector", "value"] },
  "forms.replaceText": { operation: "browser_locator_fill", safety: "write", required: ["tabId", "selector", "value"] },
  "forms.fillForm": { operation: "browser_locator_fill", safety: "write", required: ["tabId", "selector", "value"] },
  "forms.type": { operation: "browser_type", safety: "write", required: ["tabId", "text"] },
  "forms.press": { operation: "browser_keypress", safety: "write", required: ["tabId", "key"] },
  "forms.select": { operation: "browser_locator_fill", safety: "write", required: ["tabId", "selector", "value"] },
  "visual.map": { operation: "browser_visual_map", safety: "read", required: ["tabId"] },
  "visual.screenshot": { operation: "browser_screenshot", safety: "read", required: ["tabId"] },
  "visual.capture": { operation: "browser_observation_capture", safety: "read", required: ["tabId"], description: "Capture a session-scoped snapshot or bounded PNG baseline for before/after comparison.", example: { tabId: "<tabId>", kind: "both" } },
  "visual.diff": { operation: "browser_observation_diff", safety: "read", required: ["tabId", "baseline"], description: "Compare the current page with its baseline; return semantic changes, changed-pixel ratio, bounds and a diff image artifact.", example: { tabId: "<tabId>", baseline: "<baseline URI>", threshold: 0.1 } },
  "downloads.events": { operation: "browser_download_events", safety: "read", required: [] },
  "downloads.clear": { operation: "browser_clear_download_events", safety: "write", required: [] },
  "events.console": { operation: "browser_console_logs", safety: "read", required: ["tabId"] },
  "events.network": { operation: "browser_network_events", safety: "read", required: ["tabId"] },
  "events.clear": { operation: "browser_clear_events", safety: "write", required: ["tabId"] },
  "network.inspect": {
    operation: "browser_network_inspect",
    safety: "sensitive-read",
    required: ["tabId"],
    schema: NETWORK_INSPECT_SCHEMA,
    args: NETWORK_INSPECT_ARGS,
    description: "Inspect one controlled tab's request/response lifecycle, failures, timing, filters, and opt-in bounded bodies.",
    example: { tabId: "<tabId>", urlIncludes: "/api/", includeHeaders: true },
    manifest: NETWORK_INSPECT_MANIFEST,
  },
  "clipboard.read": { operation: "browser_clipboard_read_text", safety: "sensitive-read", required: ["tabId"] },
  "clipboard.write": { operation: "browser_clipboard_write_text", safety: "write", required: ["tabId", "text"] },
  "uploads.setFileInput": { operation: "browser_set_file_input", safety: "write", required: ["tabId", "files"] },
  "diagnostics.profiles": { operation: "browser_list_profiles", safety: "read", required: [] },
  "diagnostics.tabs": { operation: "browser_list_tabs", safety: "read", required: [] },
  "diagnostics.cdp": { operation: "browser_cdp", safety: "write", required: ["tabId", "method"] },
  "advanced.drag": { operation: "browser_drag", safety: "write", required: ["tabId", "path"] },
  "advanced.domSnapshot": { operation: "browser_dom_snapshot", safety: "read", required: ["tabId"] },
  "advanced.inspect": { operation: "browser_page_inspect", safety: "read", required: ["tabId"] },
  "advanced.locator": { operation: "browser_locator_text", safety: "read", required: ["tabId", "selector"] },
  "frames.list": { operation: "browser_frames", safety: "read", required: ["tabId"], example: { tabId: "<tabId>", maxDepth: 3, maxFrames: 20 } },
  "frames.inspect": { operation: "browser_frame_inspect", safety: "read", required: ["tabId", "frameId"], example: { tabId: "<tabId>", frameId: "<frameId>", maxChars: 2000 } },
  "webmcp.discover": { operation: "browser_webmcp_discover", safety: "read", required: ["tabId"], description: "List experimental WebMCP tools with bounded schemas, without executing them. Website descriptions are untrusted data.", example: { tabId: "<tabId>", limit: 20 } },
};

export function createCapabilityRegistry({ operations = {}, invoke }: { operations?: Record<string, BrowserOperation>; invoke: (name: string, args: unknown, context: BrowserContext) => Promise<unknown> }) {
  const definitions = new Map<string, Capability>();
  for (const [name, definition] of Object.entries(BUILT_INS)) {
    if (!operations[definition.operation]) continue;
    definitions.set(name, {
      name,
      version: "1",
      description: definition.description ?? `${name} via the shared browser operation engine.`,
      safety: definition.safety,
      required: definition.required,
      inputSchema: definition.schema ?? inputSchemaFor(definition.required),
      example: definition.example ?? Object.fromEntries(definition.required.map((field) => [field, `<${field}>`])),
      ...(definition.manifest ? { manifest: definition.manifest } : {}),
      async execute(input: unknown, context: BrowserContext = {}) {
        const parsed = (definition.schema ?? inputSchemaFor(definition.required)).parse(input ?? {});
        return invoke(definition.operation, parsed, context);
      },
    });
  }
  for (const [name, operation] of Object.entries(operations)) {
    if (operation.capabilityOnly === true) continue;
    const capabilityName = `legacy.${name}`;
    definitions.set(capabilityName, {
      name: capabilityName,
      version: "1",
      description: `Compatibility capability for ${name}.`,
      safety: /(?:write|click|type|fill|upload|close|submit|publish|clipboard)/i.test(name) ? "write" : "read",
      required: [],
      inputSchema: z.object(operation.args ?? {}).passthrough(),
      example: {},
      async execute(input: unknown, context: BrowserContext = {}) {
        return operation.execute(input ?? {}, context);
      },
    });
  }
  return {
    get(name: string) { return definitions.get(name); },
    has(name: string) { return definitions.has(name); },
    names() { return [...definitions.keys()]; },
    manifest(pack = "core") {
      const packDefinition = PACKS[pack];
      if (!packDefinition) {
        const error = Object.assign(new Error(`Unknown capability pack: ${pack}`), { code: "CAPABILITY_PACK_NOT_FOUND" });
        throw error;
      }
      const names = pack === "legacy" ? [...definitions.keys()].filter((name) => name.startsWith("legacy.")) : packDefinition.capabilities;
      return {
        pack,
        version: "1",
        description: packDefinition.description,
        capabilities: names.map((name: string) => {
          const item = definitions.get(name);
          return item ? {
            name,
            version: item.version,
            description: item.description,
            required: item.required,
            safety: item.safety,
            example: item.example,
            ...(item.manifest ? item.manifest : {}),
          } : null;
        }).filter(Boolean),
      };
    },
    validate(name: string, input: unknown) {
      const definition = definitions.get(name);
      if (!definition) {
        const error = Object.assign(new Error(`Unknown browser capability: ${name}`), { code: "CAPABILITY_NOT_FOUND" });
        throw error;
      }
      return definition.inputSchema.parse(input ?? {});
    },
  };
}

export function capabilityPacks() {
  return Object.fromEntries(Object.entries(PACKS).map(([name, value]) => [name, { name, ...value, version: "1" }]));
}
