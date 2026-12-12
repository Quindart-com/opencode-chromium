import { publicJson } from "./public-json.ts";
export const publicPackages = ["react", "typescript", "lodash"] as const;
export type PublicPackage = typeof publicPackages[number];
export type PackageField = "version" | "license";
export function packageResource(url: string): PublicPackage | null {
  for (const name of publicPackages) {
    const page = "https://www.npmjs.com/package/" + name;
    if (url === page || url === page + "/") return name;
  }
  return null;
}
export function packageField(label: string): PackageField | null {
  const match = /^(?:(?:get|read|show|what is) (?:the )?)?(?:(?:current|latest|package) )?(version|license)(?: of this package)?\??$/.exec(label.trim().toLowerCase());
  return match ? match[1] as PackageField : null;
}
export async function readPackage(name: PublicPackage, field: PackageField, revision: "latest" | "18.2.0" | "5.0.4" = "latest", request = fetch) {
  if (!publicPackages.includes(name) || !["version", "license"].includes(field) || !["latest", "18.2.0", "5.0.4"].includes(revision)) throw Error("SITE_TASK_UNSUPPORTED");
  const manifest = await publicJson("https://registry.npmjs.org/" + name + "/" + revision, request) as Record<string, unknown> | null;
  if (manifest?.name !== name || (revision !== "latest" && manifest.version !== revision)) throw Error("SITE_RESOURCE_MISMATCH");
  const value = manifest[field];
  const form = field === "version" ? /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/ : /^[A-Za-z0-9() .+-]+$/;
  if (typeof value !== "string" || !value.length || value.length > 96 || !form.test(value)) throw Error("SITE_SCHEMA_MISMATCH");
  return { name, [field]: value };
}
export async function verifyPackage(field: PackageField, request = fetch) {
  for (const [name, revision, license] of [["react", "18.2.0", "MIT"], ["typescript", "5.0.4", "Apache-2.0"]] as const) {
    const value = await readPackage(name, field, revision, request);
    if (value[field] !== (field === "license" ? license : revision)) throw Error("SITE_REFERENCE_MISMATCH");
  }
}
