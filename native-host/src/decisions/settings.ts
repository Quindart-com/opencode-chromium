import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { decisionChoice,decisionServices } from "../../../src/shared/decision-catalog.ts";
import { protectKey,revealKey } from "./credentials.js";
import { onejevLocalRuntime } from "./local-onejev-runtime.js";

export const providerSettingsSchema = z.object({
  provider: z.enum(["off", "jev", "openai-decisions", "onejev-local"]).default("off"),
  route: z.enum(["typesafe", "openrouter", "openai", "local"]).default("typesafe"),
  shareText: z.boolean().default(false), shareImages: z.boolean().default(false),
  textModel: z.string().regex(/^[\w/.+-]{1,100}$/).optional(),
  imageModelOverride: z.string().regex(/^[\w/.+-]{1,100}$/).optional(),
  keyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default(decisionServices.typesafe.keyEnv),
});
export type ProviderSettings = z.infer<typeof providerSettingsSchema>;
export function providerModel(settings: ProviderSettings, image = false): string | null {
  if (settings.provider === "off") return null;
  const choice = decisionChoice(settings);
  // Local OneJev uses the single bundled checkpoint; model overrides do not apply.
  if (settings.provider === "onejev-local") return choice?.model ?? null;
  return (image ? settings.imageModelOverride ?? choice?.imageModel : settings.textModel ?? choice?.model) ?? null;
}
export function providerSettingsPath(): string {
  const base = process.env.AGENT_BROWSER_PROVIDER_DIR ?? (process.platform === "win32" ?
    path.join(process.env.LOCALAPPDATA ?? os.homedir(), "OpenCodeBrowser", "providers") :
    path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "opencode-browser", "providers"));
  return path.join(base, "settings.json");
}
export function credentialPath(): string { return path.join(path.dirname(providerSettingsPath()), "credentials.json"); }
export function providerKey(settings: ProviderSettings): string | undefined {
  if (settings.provider === "onejev-local" || settings.route === "local") return undefined;
  try {
    const stored = z.record(z.string(), z.string()).parse(JSON.parse(fs.readFileSync(credentialPath(), "utf8")));
    const protectedKey = stored[settings.route];
    if (protectedKey) return revealKey(protectedKey);
  } catch { /* Environment-only installations need no credential file. */ }
  return process.env[settings.keyEnv];
}
export function storeProviderKey(route: ProviderSettings["route"], key: string | null): void {
  const file = credentialPath();
  let credentials: Record<string, string> = {};
  try { credentials = z.record(z.string(), z.string()).parse(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { /* First setup. */ }
  if (key === null) delete credentials[route]; else credentials[route] = protectKey(key);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(path.dirname(file), 0o700);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(credentials), { mode: 0o600 });
    fs.renameSync(temp, file);
    fs.chmodSync(file, 0o600);
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}
export function getProviderSettings(): ProviderSettings {
  const file = providerSettingsPath();
  return fs.existsSync(file) ? providerSettingsSchema.parse((JSON.parse(fs.readFileSync(file, "utf8")) as unknown)) : providerSettingsSchema.parse({});
}
export function configureProvider(settings: unknown): ProviderSettings {
  const validated = providerSettingsSchema.parse(settings);
  if (validated.provider !== "off" && !decisionChoice(validated)) throw new Error("Invalid provider and route");
  const file = providerSettingsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(validated, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  return validated;
}
export function providerStatus() {
  const settings = getProviderSettings();
  let stored: Record<string, string> = {};
  try { stored = z.record(z.string(), z.string()).parse(JSON.parse(fs.readFileSync(credentialPath(), "utf8"))); } catch { /* Environment-only setup. */ }
  // Presence only: decrypting here would spawn PowerShell on every status poll.
  const local = onejevLocalRuntime.status();
  const credentialConfigured = settings.provider !== "onejev-local" && Boolean(stored[settings.route] || process.env[settings.keyEnv]);
  const credentialRoutes = Object.keys(decisionServices).filter(route => Boolean(stored[route] || process.env[route === settings.route ? settings.keyEnv : decisionServices[route as keyof typeof decisionServices].keyEnv]));
  const allowed = settings.provider !== "off" && (settings.provider !== "openai-decisions" || settings.route !== "typesafe") && (settings.provider !== "jev" || settings.route !== "openai");
  const cloudReady = allowed && settings.provider !== "onejev-local" && settings.shareText && credentialConfigured;
  const localReady = settings.provider === "onejev-local" && settings.route === "local" && settings.shareText && local.available;
  const ready = settings.provider === "onejev-local" ? localReady : cloudReady;
  const reason = ready ? null :
    settings.provider === "onejev-local" ? (!local.available ? "local_runtime_missing" : !settings.shareText ? "text_sharing_not_enabled" : "invalid_provider_and_route")
      : "Disabled, text sharing not enabled, or credential environment variable missing";
  return { ...settings, ready, credentialConfigured, credentialRoutes, model: providerModel(settings), imageModel: providerModel(settings, true), local, reason };
}
