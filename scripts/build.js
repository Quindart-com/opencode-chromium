#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sourceFingerprint } from "../src/cli/source-fingerprint.ts";
import { syncReleaseMetadata } from "./sync-release-metadata.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
syncReleaseMetadata(root);
const dist = path.join(root, "dist");
const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const hostDist = path.join(root, "native-host", "dist");
const buildRoot = path.join(root, ".build");
fs.mkdirSync(buildRoot, { recursive: true });
const buildLock = path.join(buildRoot, "lock.json");
const deadline = Date.now() + 120000;
for (;;) {
  try { fs.writeFileSync(buildLock, JSON.stringify({ pid: process.pid }), { flag: "wx" }); break; }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    try {
      const owner = JSON.parse(fs.readFileSync(buildLock, "utf8"));
      try { process.kill(owner.pid, 0); } catch (cause) { if (cause.code === "ESRCH") { fs.unlinkSync(buildLock); continue; } }
    } catch { /* Another builder may be creating or removing its lock. */ }
    if (Date.now() > deadline) throw new Error("Another build is still running; retry after it completes");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
}
process.once("exit", () => { try { fs.unlinkSync(buildLock); } catch {} });

function cleanOutput(target) {
  const resolved = path.resolve(target);
  if (![dist, hostDist].includes(resolved) || !resolved.startsWith(`${root}${path.sep}`)) throw new Error("Unexpected build output path");
  fs.rmSync(resolved, { recursive: true, force: true });
}

if (process.argv.includes("--clean")) {
  cleanOutput(dist);
  cleanOutput(hostDist);
  process.stdout.write(JSON.stringify({ ok: true, cleaned: dist }) + "\n");
  process.exit(0);
}

// TypeScript 7's CLI emits the checked build (JS + declarations). A small
// token-aware pass then rewrites relative specifiers after the two source
// roots move from the shared staging tree into dist/ and native-host/dist/.
const stage = path.join(buildRoot, `stage-${randomUUID()}`);
const rootNames = [];
function collect(directory) {
  // Pin traversal order so clean checkouts emit the same declarations and tarball digest.
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const input = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(input);
    else if (/\.ts$/.test(entry.name)) rootNames.push(input);
  }
}
for (const source of ["src", "native-host/src"]) collect(path.join(root, source));

function stagedOutputPath(file) {
  const relative = path.relative(stage, file).split(path.sep).join("/");
  if (relative.startsWith("native-host/src/")) return path.join(hostDist, relative.slice(16));
  if (relative.startsWith("src/")) return path.join(dist, relative.slice(4));
  throw new Error(`Unexpected staged output path: ${relative}`);
}

function rewriteSpecifier(specifier, stagedFile) {
  if (!specifier.startsWith(".")) return specifier;
  const target = path.resolve(path.dirname(stagedFile), specifier);
  const relativeTarget = path.relative(stage, target).split(path.sep).join("/");
  let finalTarget;
  if (relativeTarget.startsWith("src/")) finalTarget = path.join(dist, relativeTarget.slice(4));
  else if (relativeTarget.startsWith("native-host/src/")) finalTarget = path.join(hostDist, relativeTarget.slice(16));
  else return specifier;
  finalTarget = finalTarget.replace(/\.ts$/, ".js");
  const finalCurrent = stagedOutputPath(stagedFile);
  const relative = path.relative(path.dirname(finalCurrent), finalTarget).split(path.sep).join("/");
  return relative.startsWith(".") ? relative : `./${relative}`;
}

function tokenize(code) {
  const tokens = [];
  let index = 0;
  let previous = "";
  const canStartRegex = () => !previous || /^(?:[({[=,:;!&|?+\-*%^~<>]|return|throw|case|delete|void|typeof|instanceof|in|of|new|else|do|yield|await)$/.test(previous);
  while (index < code.length) {
    const char = code[index];
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === "/" && code[index + 1] === "/") {
      const end = code.indexOf("\n", index + 2);
      index = end < 0 ? code.length : end + 1;
      continue;
    }
    if (char === "/" && code[index + 1] === "*") {
      const end = code.indexOf("*/", index + 2);
      index = end < 0 ? code.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const start = index;
      index += 1;
      while (index < code.length && code[index] !== char) {
        if (code[index] === "\\") index += 1;
        index += 1;
      }
      index += 1;
      tokens.push({ kind: "string", start, end: index });
      previous = "\"";
      continue;
    }
    if (char === "`") {
      const start = index;
      index += 1;
      let depth = 0;
      while (index < code.length) {
        if (code[index] === "\\") { index += 2; continue; }
        if (code[index] === "`" && depth === 0) { index += 1; break; }
        if (code[index] === "$" && code[index + 1] === "{") { depth += 1; index += 2; continue; }
        if (code[index] === "}" && depth > 0) depth -= 1;
        index += 1;
      }
      tokens.push({ kind: "template", start, end: index });
      previous = "`";
      continue;
    }
    if (char === "/" && canStartRegex()) {
      const start = index;
      index += 1;
      let inClass = false;
      while (index < code.length) {
        const current = code[index];
        if (current === "\\") { index += 2; continue; }
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) { index += 1; break; }
        index += 1;
      }
      while (index < code.length && /[a-z]/i.test(code[index])) index += 1;
      tokens.push({ kind: "regex", start, end: index });
      previous = "/regex";
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const start = index;
      index += 1;
      while (index < code.length && /[\w$]/.test(code[index])) index += 1;
      tokens.push({ kind: "identifier", start, end: index });
      previous = code.slice(start, index);
      continue;
    }
    if (/[0-9]/.test(char)) {
      const start = index;
      index += 1;
      while (index < code.length && /[\w.]/.test(code[index])) index += 1;
      tokens.push({ kind: "number", start, end: index });
      previous = "0";
      continue;
    }
    tokens.push({ kind: "punct", start: index, end: index + 1 });
    previous = char;
    index += 1;
  }
  return tokens;
}

function rewriteSpecifiers(code, stagedFile) {
  const tokens = tokenize(code);
  const replacements = [];
  const tokenText = (token) => code.slice(token.start, token.end);
  const isIdentifier = (token, value) => token?.kind === "identifier" && tokenText(token) === value;
  const isPunct = (token, value) => token?.kind === "punct" && tokenText(token) === value;
  const addReplacement = (token, specifier) => {
    const rewritten = rewriteSpecifier(specifier, stagedFile);
    if (rewritten !== specifier) replacements.push({ start: token.start + 1, end: token.end - 1, value: rewritten });
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (isIdentifier(token, "from") && next?.kind === "string") {
      addReplacement(next, code.slice(next.start + 1, next.end - 1));
    } else if (isIdentifier(token, "import") && next?.kind === "string") {
      addReplacement(next, code.slice(next.start + 1, next.end - 1));
    } else if (isIdentifier(token, "import") && isPunct(next, "(") && tokens[index + 2]?.kind === "string") {
      const literal = tokens[index + 2];
      addReplacement(literal, code.slice(literal.start + 1, literal.end - 1));
    } else if (isIdentifier(token, "require") && isPunct(next, "(") && tokens[index + 2]?.kind === "string") {
      const literal = tokens[index + 2];
      addReplacement(literal, code.slice(literal.start + 1, literal.end - 1));
    } else if (isIdentifier(token, "new") && isIdentifier(next, "URL") && isPunct(tokens[index + 2], "(") && tokens[index + 3]?.kind === "string") {
      const literal = tokens[index + 3];
      const specifier = code.slice(literal.start + 1, literal.end - 1);
      if (specifier.endsWith(".ts")) addReplacement(literal, specifier);
    }
  }
  if (!replacements.length) return code;
  let output = code;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    output = `${output.slice(0, replacement.start)}${replacement.value}${output.slice(replacement.end)}`;
  }
  return output;
}

function rewriteEmitted(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) rewriteEmitted(entryPath);
    else if (/\.(?:js|d\.ts)$/.test(entry.name)) {
      const original = fs.readFileSync(entryPath, "utf8");
      const rewritten = rewriteSpecifiers(original, entryPath);
      if (rewritten !== original) fs.writeFileSync(entryPath, rewritten, "utf8");
    }
  }
}

const configPath = path.join(buildRoot, `tsconfig-${randomUUID()}.json`);
fs.mkdirSync(stage, { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({
  compilerOptions: {
    target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext",
    rootDir: root, outDir: stage, allowJs: false, strict: true, skipLibCheck: true,
    noUncheckedIndexedAccess: true, noImplicitOverride: true, noFallthroughCasesInSwitch: true,
    noEmitOnError: true, rewriteRelativeImportExtensions: true, declaration: true,
  },
  files: rootNames,
}, null, 2));
const tsc = spawnSync(process.execPath, [path.join(root, "node_modules", "typescript", "lib", "tsc.js"), "-p", configPath], {
  cwd: root, stdio: "inherit",
});
fs.rmSync(configPath, { force: true });
if (tsc.error) { fs.rmSync(stage, { recursive: true, force: true }); throw tsc.error; }
if (tsc.status !== 0) {
  fs.rmSync(stage, { recursive: true, force: true });
  process.exit(tsc.status ?? 1);
}
rewriteEmitted(stage);
const outputs = [[path.join(stage, "src"), dist], [path.join(stage, "native-host", "src"), hostDist]];
for (const [input] of outputs) if (!fs.existsSync(input)) { fs.rmSync(stage, { recursive: true, force: true }); throw new Error(`Compiler output is missing: ${input}`); }
const previous = [];
const published = [];
try {
  for (const [input, target] of outputs) {
    if (fs.existsSync(target)) {
      const backup = path.join(stage, `previous-${previous.length}`);
      fs.renameSync(target, backup);
      previous.push([backup, target]);
    }
    fs.renameSync(input, target);
    published.push(target);
  }
} catch (error) {
  for (const target of published.reverse()) cleanOutput(target);
  for (const [backup, target] of previous.reverse()) fs.renameSync(backup, target);
  throw error;
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}

// Local inference helpers are Python modules shipped next to their compiled
// TypeScript callers (the native host never downloads or installs them).
const hostSource = path.join(root, "native-host", "src");
for (const entry of fs.readdirSync(hostSource, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".py")) continue;
  const source = path.join(entry.parentPath, entry.name);
  const target = path.join(hostDist, path.relative(hostSource, source));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

for (const relative of ["cli/index.js", "adapters/mcp/server.js"]) {
  fs.chmodSync(path.join(dist, relative), 0o755);
}

const files = fs.readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory())
  .map(entry => path.relative(dist, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, "/"));
const hash = createHash("sha256");
for (const file of files.sort()) hash.update(file).update(fs.readFileSync(path.join(dist, file)));
const manifest = {
  name: packageJson.name,
  version: packageJson.version,
  generatedAt: new Date(process.env.SOURCE_DATE_EPOCH === undefined ? Date.now() : Number(process.env.SOURCE_DATE_EPOCH) * 1000).toISOString(),
  source: "src",
  // Lets a launcher prove the bundle still matches the checked-out tree.
  sourceSha256: sourceFingerprint(root),
  files: files.length,
  sha256: hash.digest("hex"),
};
fs.writeFileSync(path.join(dist, "build-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify({ ok: true, dist, ...manifest }, null, 2)}\n`);
