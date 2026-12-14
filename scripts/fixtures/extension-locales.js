import fs from "node:fs";

export function localeMessages(catalog) {
  return Object.fromEntries(Object.entries(catalog).map(([key, value]) => [key, value.message]));
}

export function readLocaleMessages(file) {
  return localeMessages(JSON.parse(fs.readFileSync(file, "utf8")));
}
