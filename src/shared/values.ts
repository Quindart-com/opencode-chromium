export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function requiredRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError("Expected an object");
  return value;
}

export function valueAfter(argv: string[], flag: string) {
  const index = argv.indexOf(flag);
  return index < 0 ? undefined : argv[index + 1];
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = Number(bytes) || 0;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function maskIdentifier(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) return "";
  if (value.length <= 8) return `${value[0]}…`;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

export function normalizeProfileLabel(label: unknown): string | null {
  if (label === null || label === undefined) return null;
  return String(label).replace(/[\r\n\t]+/g, " ").trim().slice(0, 80) || null;
}
