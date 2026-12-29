import { applyEdits,createScanner,modify,parse,parseTree,SyntaxKind,type Node,type ParseError } from "jsonc-parser";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath,pathToFileURL } from "node:url";
import { parse as parseToml,stringify as stringifyToml } from "smol-toml";
import { harnessDefinitions,type HarnessId } from "../shared/harnesses.ts";
import { samePath } from "../shared/node-files.ts";
import { PRODUCT } from "../shared/product.ts";
import { record } from "../shared/values.ts";
import { deepSeekManaged,planDeepSeek } from "./deepseek.ts";

export const SERVER_ID = PRODUCT.pluginId;
export type { HarnessId };
export interface ConfigOptions {
  client: HarnessId;
  serverPath: string;
  alternateServerPath?: string;
  action?: "install" | "uninstall";
  version?: string;
  interpreter?: string;
}
type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Configuration must contain objects");
  return value as ObjectValue;
}
function ownPlugin(entry: unknown, expected: string): boolean {
  const raw = typeof entry === "string" ? entry : typeof entry === "object" && entry !== null ? Reflect.get(entry, "package") : undefined;
  if (typeof raw !== "string") return false;
  if (/^(?:opencode-chromium|opencode-browser-plugin)(?:@[^/]+)?$/.test(raw)) return true;
  let resolved = raw;
  try { if (raw.startsWith("file:")) resolved = fileURLToPath(raw); } catch { return false; }
  if (expected && path.resolve(resolved) === path.resolve(expected)) return true;
  // The managed V2 directory and legacy file launcher represent the same plugin.
  if (expected && path.basename(expected) === "plugin.mjs" && path.resolve(resolved) === path.join(path.dirname(path.resolve(expected)), "v2")) return true;
  try {
    return record(JSON.parse(fs.readFileSync(path.join(resolved, "package.json"), "utf8")) as unknown).name === "opencode-chromium";
  } catch { return false; }
}
function jsonConfig(before: string, strict = false): ObjectValue {
  const errors: ParseError[] = [];
  const value: unknown = parse(before.trim() ? before : "{}", errors, { allowTrailingComma: !strict, disallowComments: strict });
  if (errors.length) throw new Error("Invalid JSON/JSONC configuration; no files changed");
  return object(value);
}
function readJsonConfig(source: string, client: HarnessId) {
  const strict = client === "antigravity" || client === "cline";
  // JSONC tree offsets and edits must refer to the same text, without the BOM.
  const prefix = !strict && source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = source.slice(prefix.length);
  return { prefix, text, strict, config: jsonConfig(text, strict) };
}
function set(text: string, keys: string[], value: unknown): string {
  return applyEdits(text.trim() ? text : "{}\n", modify(text.trim() ? text : "{}\n", keys, value, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n" },
  }));
}
function jsonMcpKey(client: HarnessId) {
  const definition = client === "opencode-mcp" ? null : harnessDefinitions[client];
  return definition && "mcpKey" in definition ? definition.mcpKey : undefined;
}
function ownsStdioServer(entry: ObjectValue, expected?: string): boolean {
  const { command,args,type,transport,transportType } = entry;
  if (!expected || typeof command !== "string" || !command || !Array.isArray(args) || args.length !== 1 || typeof args[0] !== "string") return false;
  if ([type, transport, transportType].some(value => value !== undefined && value !== "stdio") ||
      ["url", "serverUrl", "httpUrl", "headers"].some(key => Object.hasOwn(entry, key))) return false;
  return process.platform === "win32" ? samePath(path.normalize(args[0]), path.normalize(expected)) : args[0] === expected;
}
function ownsJsonMcp(value: unknown, expected?: string): boolean {
  return ownsStdioServer(record(value), expected);
}
function ownsT3Mcp(value: unknown, expected?: string): boolean {
  const transport = record(record(value).transport);
  return transport.type === "stdio" && ownsStdioServer(transport, expected);
}
function jsonMcpProperty(before: string, key: string) {
  const containers = parseTree(before, [], { allowTrailingComma: true })?.children?.filter(node => node.children?.[0]?.value === key) ?? [];
  const entries = containers[0]?.children?.[1]?.children ?? [];
  const index = entries.findIndex(node => node.children?.[0]?.value === SERVER_ID);
  // The parser reads the last duplicate key, but modify() edits the first.
  const entry = entries[index]?.children?.[1];
  const keys = entry?.type === "object" ? entry.children?.map(node => node.children?.[0]?.value) ?? [] : [];
  if (containers.length > 1 || entries.slice(index + 1).some(node => node.children?.[0]?.value === SERVER_ID) || new Set(keys).size !== keys.length) {
    throw new Error(`Duplicate MCP configuration keys for ${SERVER_ID}`);
  }
  return { property: entries[index], previous: entries[index - 1] };
}
function removeJsonProperty(before: string, property: Node, previous?: Node): string {
  const scanner = createScanner(before, true);
  const commaAfter = (node: Node) => {
    scanner.setPosition(node.offset + node.length);
    return scanner.scan() === SyntaxKind.CommaToken ? scanner.getTokenOffset() : undefined;
  };
  // Edit the comma separately so a neighbouring property's inline comment survives.
  const comma = commaAfter(property) ?? (previous && commaAfter(previous));
  const edits = [{ offset: property.offset, length: property.length, content: "" }];
  if (comma !== undefined) edits.push({ offset: comma, length: 1, content: "" });
  return applyEdits(before, edits);
}
export function nativeCodexPluginEnabled(before: string): boolean {
  const plugins = object(parseToml(before).plugins);
  return Object.entries(plugins).some(([name, settings]) =>
    name.startsWith(`${SERVER_ID}@`) && object(settings).enabled === true);
}
export function nativeCodexMcpEnabled(before: string): boolean {
  return Object.entries(object(parseToml(before).plugins)).some(([name, settings]) => {
    const plugin = object(settings);
    return name.startsWith(`${SERVER_ID}@`) && plugin.enabled === true && object(object(plugin.mcp_servers)[SERVER_ID]).enabled !== false;
  });
}

export function managedConfiguration(before: string, client: HarnessId, serverPath = ""): boolean {
  try {
    if (client === "dsh") return deepSeekManaged(before);
    if (client === "codex") return nativeCodexMcpEnabled(before) || object(parseToml(before).mcp_servers)[SERVER_ID] !== undefined;
    const { config, text } = readJsonConfig(before, client);
    if (client === "t3") return !!jsonMcpProperty(text, "mcpServers").property && ownsT3Mcp(object(config.mcpServers)[SERVER_ID], serverPath);
    const mcpKey = jsonMcpKey(client);
    if (mcpKey) return ownsJsonMcp(object(config[mcpKey])[SERVER_ID], serverPath) && !!jsonMcpProperty(text, mcpKey).property;
    const plugins = [...(Array.isArray(config.plugin) ? config.plugin : []), ...(Array.isArray(config.plugins) ? config.plugins : [])];
    const mcp = object(config.mcp);
    return plugins.some(entry => ownPlugin(entry, serverPath)) || mcp[SERVER_ID] !== undefined || object(mcp.servers)[SERVER_ID] !== undefined;
  } catch { return false; }
}

/** Locate tables without treating a header inside a multiline TOML value as one. */
function codexTables(before: string): Array<{ start: number; end: number; owned: boolean }> {
  const headers: Array<{ start: number; owned: boolean }> = [];
  for (const match of before.matchAll(/^[ \t]*\[[^\r\n]*\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/gm)) {
    try {
      parseToml(before.slice(0, match.index));
      const table = parseToml(match[0]);
      const servers = table.mcp_servers;
      headers.push({ start: match.index, owned: Boolean(servers && typeof servers === "object" && SERVER_ID in servers) });
    } catch { /* incomplete multiline values are not table boundaries */ }
  }
  return headers.map((header, index) => ({ ...header, end: headers[index + 1]?.start ?? before.length }));
}

function codexConfig(before: string, options: ConfigOptions): string {
  const parsed = parseToml(before);
  const existing = object(object(parsed.mcp_servers)[SERVER_ID]);
  const owned = codexTables(before).filter(table => table.owned);
  const removing = options.action === "uninstall" || nativeCodexMcpEnabled(before);
  if (removing) {
    if (!owned.length && Object.keys(existing).length) throw new Error("Inline Codex browser settings require manual removal; no files changed");
    return owned.reverse().reduce((text, table) => text.slice(0, table.start) + text.slice(table.end), before);
  }
  const fields = { ...existing, command: options.interpreter ?? process.execPath,
    args: [options.serverPath], startup_timeout_sec: existing.startup_timeout_sec ?? 20,
    tool_timeout_sec: existing.tool_timeout_sec ?? 120 };
  if (owned.length && existing.command === fields.command && JSON.stringify(existing.args) === JSON.stringify(fields.args)) return before;
  if (!owned.length && Object.keys(existing).length) throw new Error("Inline Codex browser settings require manual migration; no files changed");
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  const block = stringifyToml({ mcp_servers: { [SERVER_ID]: fields } }).replaceAll("\n", eol);
  const first = owned[0];
  const after = first ? owned.reverse().reduce((text, table) =>
    text.slice(0, table.start) + (table.start === first.start ? block : "") + text.slice(table.end), before) :
    `${before}${before && !before.endsWith("\n") ? eol : ""}${block}`;
  parseToml(after);
  return after;
}

function t3Config(before: string, options: ConfigOptions): string {
  const { prefix, text, config } = readJsonConfig(before, "t3");
  const mcpKey = "mcpServers";
  const existing = object(record(config[mcpKey])[SERVER_ID]);
  const { property, previous } = jsonMcpProperty(text, mcpKey);
  if (property && !ownsT3Mcp(existing, options.serverPath) && !ownsT3Mcp(existing, options.alternateServerPath)) {
    throw new Error(`MCP server name collision for ${SERVER_ID}`);
  }
  let after = text;
  if (options.action === "uninstall") {
    if (property) after = removeJsonProperty(text, property, previous);
  } else {
    const existingTransport = record(existing.transport);
    after = set(after, [mcpKey, SERVER_ID, "enabled"], true);
    after = set(after, [mcpKey, SERVER_ID, "transport", "type"], "stdio");
    after = set(after, [mcpKey, SERVER_ID, "transport", "command"], options.interpreter ?? process.execPath);
    after = set(after, [mcpKey, SERVER_ID, "transport", "args"], [options.serverPath]);
    if (!Array.isArray(existingTransport.env)) after = set(after, [mcpKey, SERVER_ID, "transport", "env"], []);
  }
  jsonConfig(after);
  return prefix + after;
}

/** Pure, validated planning. JSONC edits preserve unrelated bytes and comments. */
export function planConfiguration(source: string, options: ConfigOptions): string {
  if (options.client === "dsh") return planDeepSeek(source, options.serverPath, options.interpreter ?? process.execPath, options.action === "uninstall");
  if (options.client === "codex") return codexConfig(source, options);
  if (options.client === "t3") return t3Config(source, options);
  const { client } = options;
  const { prefix, text: before, config, strict } = readJsonConfig(source, client);
  let after = before;
  const installing = options.action !== "uninstall";
  const mcpKey = jsonMcpKey(client);
  if (mcpKey) {
    const existing = object(config[mcpKey])[SERVER_ID];
    const { property, previous } = jsonMcpProperty(before, mcpKey);
    const entry = [mcpKey, SERVER_ID];
    if (property && !ownsJsonMcp(existing, options.serverPath) && !ownsJsonMcp(existing, options.alternateServerPath)) {
      throw new Error(`MCP server name collision for ${SERVER_ID}`);
    }
    if (!installing) after = property ? removeJsonProperty(before, property, previous) : before;
    else {
      const fields = { ...(client === "vscode" ? { type: "stdio" } : {}), command: options.interpreter ?? process.execPath, args: [options.serverPath] };
      after = property ? Object.entries(fields).reduce((text, [key, value]) => set(text, [...entry, key], value), before) : set(before, entry, fields);
    }
    jsonConfig(after, strict);
    return prefix + after;
  }
  const major = Number.parseInt(options.version ?? "1", 10);
  const key = major >= 2 ? "plugins" : "plugin";
  const otherKey = key === "plugins" ? "plugin" : "plugins";
  for (const name of [key, otherKey]) if (config[name] !== undefined && !Array.isArray(config[name])) throw new Error(`Invalid ${name} array`);
  const plugins = [...(config[key] as unknown[] ?? []), ...(config[otherKey] as unknown[] ?? [])]
    .filter(entry => !ownPlugin(entry, options.serverPath));
  if (installing && options.client === "opencode") plugins.push(pathToFileURL(path.resolve(major >= 2 && path.basename(options.serverPath) === "plugin.mjs" ? path.join(path.dirname(options.serverPath), "v2") : options.serverPath)).href);
  after = set(after, [key], plugins);
  if (config[otherKey] !== undefined) after = set(after, [otherKey], undefined);
  const mcp = object(config.mcp);
  if (mcp.servers !== undefined) {
    const legacy = object(mcp.servers);
    if (legacy[SERVER_ID] !== undefined) {
      after = set(after, ["mcp", "servers", SERVER_ID], undefined);
      if (Object.keys(legacy).length === 1) after = set(after, ["mcp", "servers"], undefined);
    }
  }
  if (mcp[SERVER_ID] !== undefined || options.client === "opencode-mcp") {
    after = set(after, ["mcp", SERVER_ID], installing && options.client === "opencode-mcp" ? {
      type: "local", command: [options.interpreter ?? process.execPath, options.serverPath], timeout: 120000,
    } : undefined);
  }
  jsonConfig(after);
  return prefix + after;
}
