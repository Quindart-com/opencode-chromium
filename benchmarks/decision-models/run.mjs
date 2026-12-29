#!/usr/bin/env node
/**
 * Complex-page & visual decision benchmark:
 * OneJev1.6-0.8B (official multimodal BF16 checkpoint) versus the current
 * Snowflake Arctic Embed XS + lexical page ranker.
 *
 * Run from the repository root:
 *   node benchmarks/decision-models/run.mjs
 *
 * Models are never downloaded. OneJev is read in place from
 * %LOCALAPPDATA%/Benson/Models/OneJev/OneJev1.6-0.8B; Snowflake is read from
 * the existing reports/local-decision-models cache.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, platform, arch, release, totalmem } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const outDir = join(root, "reports", "onejev-vs-snowflake");
const shotsDir = join(outDir, "screenshots");
mkdirSync(shotsDir, { recursive: true });

const fixture = JSON.parse(readFileSync(join(here, "fixtures.json"), "utf8"));
const round = (value, digits = 2) => value == null ? null : Number(Number(value).toFixed(digits));
const mean = (values) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const percentile = (values, quantile) => {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1))];
};

function findBrowser() {
  const candidates = [
    process.env.BENCHMARK_BROWSER_BIN,
    join(root, "reports", "issue-review-tools", "browsers", "chromium-1259", "chrome-win64", "chrome.exe"),
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe",
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate));
}

function hashSeed(value) {
  return createHash("sha256").update(value).digest().readUInt32LE(0);
}
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffle(values, seed) {
  const list = values.slice();
  const random = mulberry32(seed);
  for (let index = list.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [list[index], list[swap]] = [list[swap], list[index]];
  }
  return list;
}

async function capturePages() {
  const executablePath = findBrowser();
  assert(executablePath, "No local Chromium-compatible browser found. Set BENCHMARK_BROWSER_BIN to an installed browser executable.");
  const browser = await chromium.launch({
    executablePath, headless: true, timeout: 20000,
    args: ["--disable-extensions", "--disable-background-networking"],
  });
  const pages = [];
  try {
    for (const meta of fixture.pages) {
      const file = join(here, meta.file);
      assert(existsSync(file), `Missing fixture page ${file}`);
      const page = await browser.newPage({ viewport: fixture.viewport, deviceScaleFactor: 1 });
      await page.goto(pathToFileURL(file).href, { waitUntil: "load", timeout: 15000 });
      const extracted = await page.evaluate(() => {
        const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
        const roleOf = (el) => {
          if (el.dataset.role) return el.dataset.role;
          const tag = el.tagName.toLowerCase();
          if (/^h[1-6]$/.test(tag)) return "heading";
          if (tag === "a") return "link";
          if (tag === "button") return "button";
          if (tag === "select") return "combobox";
          if (tag === "textarea") return "textbox";
          if (tag === "input") {
            if (el.type === "checkbox") return "checkbox";
            if (el.type === "radio") return "radio";
            return "textbox";
          }
          if (["p", "li", "td", "blockquote"].includes(tag)) return "paragraph";
          return "generic";
        };
        const headingPathOf = (el) => {
          if (el.dataset.heading) return el.dataset.heading.split(">").map(clean).filter(Boolean);
          const section = el.closest("[data-heading]");
          return section?.dataset.heading ? section.dataset.heading.split(">").map(clean).filter(Boolean) : [];
        };
        const landmarkOf = (el) => {
          if (el.dataset.landmark) return el.dataset.landmark;
          const landmark = el.closest("nav,header,aside,main,footer,section,article");
          return landmark?.dataset?.landmark || landmark?.tagName?.toLowerCase() || undefined;
        };
        const nameOf = (el, role) => {
          const aria = el.getAttribute("aria-label");
          if (aria) return clean(aria);
          if (role === "paragraph") return "";
          if (role === "textbox" || role === "combobox") {
            return clean(el.getAttribute("placeholder") || el.value || el.innerText || el.getAttribute("title") || "");
          }
          return clean(el.innerText || el.value || el.getAttribute("title") || "");
        };
        const textOf = (el, role, name) => {
          if (el.dataset.text) return clean(el.dataset.text);
          if (role === "paragraph") return clean(el.innerText);
          if (role === "heading") return clean(el.innerText) === name ? "" : clean(el.innerText);
          return "";
        };
        const units = [];
        const seen = new Set();
        for (const el of document.querySelectorAll("[data-node-id]")) {
          const id = el.dataset.nodeId;
          if (!id || seen.has(id)) throw new Error(`Missing or duplicate data-node-id: ${id}`);
          seen.add(id);
          const rect = el.getBoundingClientRect();
          const role = roleOf(el);
          const name = nameOf(el, role);
          const text = textOf(el, role, name);
          const disabled = el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true" || el.dataset.disabled === "true";
          const interactive = !["paragraph", "heading", "text", "generic", "region"].includes(role) && el.dataset.interactive !== "false";
          const unit = {
            node_id: id, kind: role, role, tagName: el.tagName.toLowerCase(),
            name: name || undefined, text: text || undefined,
            placeholder: el.getAttribute("placeholder") || undefined,
            headingPath: headingPathOf(el), landmark: landmarkOf(el), selector: `[data-node-id="${id}"]`,
            boundingBox: {
              x: Math.round(rect.x * 100) / 100, y: Math.round(rect.y * 100) / 100,
              width: Math.round(rect.width * 100) / 100, height: Math.round(rect.height * 100) / 100,
            },
            interactive, disabled,
            inViewport: rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth,
          };
          for (const key of Object.keys(unit)) if (unit[key] === undefined) delete unit[key];
          units.push(unit);
        }
        return { units, viewport: { width: innerWidth, height: innerHeight }, scrollHeight: document.documentElement.scrollHeight, bodyTextLength: document.body.innerText.length };
      });
      assert(extracted.units.length >= 12, `Expected a dense page, got ${extracted.units.length} units for ${meta.id}`);
      const screenshot = join(shotsDir, `${meta.id}.jpg`);
      const jpeg = await page.screenshot({ type: "jpeg", quality: 72, fullPage: false });
      writeFileSync(screenshot, jpeg);
      pages.push({
        ...meta, units: extracted.units,
        screenshot: relative(root, screenshot).replaceAll("\\", "/"), screenshotBytes: jpeg.length,
        viewport: extracted.viewport, scrollHeight: extracted.scrollHeight, bodyTextLength: extracted.bodyTextLength,
      });
      console.error(`Captured ${meta.id}: ${extracted.units.length} units, scrollHeight ${extracted.scrollHeight}px, screenshot ${(jpeg.length / 1024).toFixed(0)} KiB`);
      await page.close();
    }
    // Prepare each screenshot exactly like the extension's production Jev path:
    // at most 110,592 pixels, sides 280..768, JPEG quality 0.45, max 200 KiB.
    const helper = await browser.newPage();
    for (const page of pages) {
      const full = readFileSync(join(root, page.screenshot));
      const prepared = await helper.evaluate(async (base64) => {
        const image = new Image();
        image.src = `data:image/jpeg;base64,${base64}`;
        await image.decode();
        const scale = Math.max(Math.min(1, Math.sqrt(110592 / (image.naturalWidth * image.naturalHeight))), 280 / Math.min(image.naturalWidth, image.naturalHeight));
        const width = Math.round(image.naturalWidth * scale), height = Math.round(image.naturalHeight * scale);
        if (width < 280 || height < 280 || width > 768 || height > 768) throw new Error("Screenshot outside production image bounds");
        const canvas = document.createElement("canvas");
        canvas.width = width; canvas.height = height;
        canvas.getContext("2d").drawImage(image, 0, 0, width, height);
        return { data: canvas.toDataURL("image/jpeg", 0.45), width, height };
      }, full.toString("base64"));
      const bytes = Buffer.from(prepared.data.split(",")[1], "base64");
      assert(bytes.length <= 200_000, `Prepared screenshot exceeds 200 KiB: ${page.id}`);
      const preparedPath = join(shotsDir, `${page.id}-jev.jpg`);
      writeFileSync(preparedPath, bytes);
      page.preparedScreenshot = relative(root, preparedPath).replaceAll("\\", "/");
      page.preparedWidth = prepared.width; page.preparedHeight = prepared.height; page.preparedBytes = bytes.length;
      page.preparedDataUrl = prepared.data;
      console.error(`Prepared Jev image for ${page.id}: ${prepared.width}x${prepared.height}, ${(bytes.length / 1024).toFixed(1)} KiB`);
    }
    await helper.close();
  } finally {
    await browser.close();
  }
  return pages;
}

function buildSlate(task, page) {
  const unitById = new Map(page.units.map((unit) => [unit.node_id, unit]));
  const accepted = task.accepted ?? [];
  const ordered = task.ordered?.length ? task.ordered : accepted;
  for (const id of [...accepted, ...ordered, ...(task.hardDistractors ?? [])]) {
    assert(unitById.has(id), `Task ${task.id} references unknown unit ${id} on page ${page.id}`);
  }
  for (const id of accepted) assert(ordered.includes(id), `Task ${task.id} ordered list must contain every accepted unit`);
  const size = Math.min(16, Math.max(task.slateSize ?? 10, accepted.length + (task.hardDistractors ?? []).length));
  const chosen = [];
  const seen = new Set();
  const add = (id) => { if (!seen.has(id)) { seen.add(id); chosen.push(id); } };
  for (const id of accepted) add(id);
  for (const id of task.hardDistractors ?? []) { if (chosen.length < size) add(id); }
  const remaining = shuffle(page.units.map((unit) => unit.node_id).filter((id) => !seen.has(id)), hashSeed(task.id));
  for (const id of remaining) { if (chosen.length >= size) break; add(id); }
  return shuffle(chosen, hashSeed(`${task.id}:order`));
}

function describeForOneJev(unit) {
  const role = `${unit.disabled ? "disabled " : ""}${unit.role || unit.kind || "element"}`;
  const label = [unit.name, unit.label, unit.placeholder, unit.text].find((value) => typeof value === "string" && value.trim()) ?? "";
  const section = unit.headingPath?.length ? `section ${unit.headingPath.join(" > ")}` : unit.landmark ? `landmark ${unit.landmark}` : "";
  const text = unit.text && unit.text !== label ? unit.text : "";
  const description = [role, label, section, text].filter(Boolean).join(" | ");
  return description.length > 360 ? `${description.slice(0, 357)}...` : description;
}

const PURPOSE_INSTRUCTIONS = {
  select: "Choose the one control that performs the requested action on this page. Prefer an enabled control. If none of the options matches the request, choose none.",
  rank: "Choose the option most directly relevant to the request. If none of the options is relevant, choose none.",
  verify: "Choose the passage that directly confirms or answers the request. If none of the passage options confirms it, choose none.",
};
const NONE_DESCRIPTIONS = {
  select: "None of the controls matches the request.",
  rank: "None of the options is relevant to the request.",
  verify: "None of the passages confirms the request.",
};
const VISUAL_INSTRUCTION = "Use the page state and, when provided, the attached screenshot, to choose the option that best answers the request. If none of the options matches, choose none.";

function buildOneJevJobs(snowflake, textTasks, visualTasks, pageById, preparedDataUrls) {
  const jobs = [];
  const mappings = new Map();
  const pushJob = (task, condition, ids, page, options = {}) => {
    const unitById = new Map(page.units.map((unit) => [unit.node_id, unit]));
    const criteria = {};
    const keyToId = {};
    ids.forEach((id, index) => {
      const key = `c${index + 1}`;
      keyToId[key] = id;
      criteria[key] = describeForOneJev(unitById.get(id));
    });
    criteria.none = NONE_DESCRIPTIONS[task.purpose] ?? NONE_DESCRIPTIONS.select;
    const id = `${task.id}:${condition}`;
    mappings.set(id, { criteria: keyToId, noneKey: "none", ids });
    const job = {
      id,
      state: options.state ?? { request: task.query, page: page.title },
      instructions: options.instructions ?? PURPOSE_INSTRUCTIONS[task.purpose] ?? PURPOSE_INSTRUCTIONS.select,
      purpose: task.purpose, criteria,
    };
    if (options.image) job.image = options.image;
    jobs.push(job);
  };

  for (const task of textTasks) {
    const page = pageById.get(task.page);
    const sf = snowflake.pages[task.page].tasks[task.id];
    pushJob(task, "slate", task.slate, page);
    pushJob(task, "slateReverse", task.slate.slice().reverse(), page);
    pushJob(task, "snowflakeFull", sf.full.ranked, page);
    pushJob(task, "lexicalFull", sf.lexical.ranked, page);
    pushJob(task, "imageSlate", task.slate, page, {
      state: { request: task.query, page: page.title, screen: "<image:1>" },
      instructions: `${PURPOSE_INSTRUCTIONS[task.purpose] ?? PURPOSE_INSTRUCTIONS.select} Use the attached screenshot to resolve visual layout, state, and controls.`,
      image: preparedDataUrls.get(page.id),
    });
  }
  for (const task of visualTasks) {
    const page = pageById.get(task.page);
    pushJob(task, "textSlate", task.slate, page, { instructions: VISUAL_INSTRUCTION });
    pushJob(task, "imageSlate", task.slate, page, {
      state: { request: task.query, page: page.title, screen: "<image:1>" },
      instructions: VISUAL_INSTRUCTION,
      image: preparedDataUrls.get(page.id),
    });
  }
  return { jobs, mappings };
}

function resolveOneJevArm(result, mapping) {
  if (!result || result.error) {
    return { chosenId: null, ranking: [], probabilities: { none: 1 }, pNone: 1, confidence: 0, margin: 0, elapsedMs: result?.elapsed_ms ?? 0, inputTokens: result?.input_tokens ?? 0, usedImage: false, imageBytes: 0, choiceKey: null, error: result?.error ?? "missing_result" };
  }
  const probabilities = {};
  for (const [key, probability] of Object.entries(result.probabilities)) {
    const id = key === mapping.noneKey ? "none" : mapping.criteria[key];
    if (id) probabilities[id] = probability;
  }
  const ranking = Object.entries(probabilities)
    .filter(([id]) => id !== "none")
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);
  const chosenId = result.choice === mapping.noneKey ? null : mapping.criteria[result.choice] ?? null;
  return {
    chosenId, ranking, probabilities, pNone: probabilities.none ?? 0,
    confidence: result.confidence, margin: result.margin, elapsedMs: result.elapsed_ms,
    inputTokens: result.input_tokens, usedImage: result.used_image === true, imageBytes: result.image_bytes ?? 0,
    choiceKey: result.choice, error: null,
  };
}

function oneJevArm(entry) {
  return { ranking: entry.ranking, chosen: entry.chosenId, ms: entry.elapsedMs, confidence: entry.confidence, pNone: entry.pNone };
}
function forcedArm(entry) {
  return { ranking: entry.ranking, chosen: entry.ranking[0] ?? null, ms: entry.ms };
}

const hadvanced = {
  evaluate(method, task, entry) {
    const raw = method.get(entry);
    const ranking = raw.ranking ?? [];
    const chosen = raw.chosen ?? null;
    const accepted = task.accepted ?? [];
    const answerable = accepted.length > 0;
    const correct = answerable ? chosen != null && accepted.includes(chosen) : chosen == null;
    const wrongSelection = answerable ? chosen != null && !accepted.includes(chosen) : chosen != null;
    const missedMatch = answerable && chosen == null;
    const firstAccepted = ranking.findIndex((id) => accepted.includes(id));
    return {
      taskId: task.id, category: task.category, page: task.page, purpose: task.purpose,
      chosen: chosen ?? null, rankingTop: ranking.slice(0, 5), rankingFull: ranking,
      correct, wrongSelection, missedMatch,
      forcedTop1: answerable && ranking.length > 0 && accepted.includes(ranking[0]),
      recallAt3: answerable && ranking.slice(0, 3).some((id) => accepted.includes(id)),
      recallAt5: answerable && ranking.slice(0, 5).some((id) => accepted.includes(id)),
      reciprocalRank: answerable && firstAccepted >= 0 ? 1 / (firstAccepted + 1) : answerable ? 0 : null,
      ms: raw.ms ?? 0, confidence: raw.confidence ?? null, pNone: raw.pNone ?? null,
    };
  },
};

function discountedGain(values) {
  return values.reduce((sum, value, index) => sum + value / Math.log2(index + 2), 0);
}

function summarizeSuite(taskList, methodDefs, entries) {
  const result = {};
  for (const method of methodDefs) {
    const rows = taskList.map((task) => hadvanced.evaluate(method, task, entries[task.id]));
    const answerableTasks = taskList.filter((task) => (task.accepted ?? []).length > 0);
    const noMatchTasks = taskList.filter((task) => !(task.accepted ?? []).length);
    const rowById = new Map(rows.map((row) => [row.taskId, row]));
    const answerableRows = answerableTasks.map((task) => rowById.get(task.id));
    const noMatchRows = noMatchTasks.map((task) => rowById.get(task.id));
    const rankTasks = taskList.filter((task) => task.purpose === "rank");
    const ndcg = rankTasks.length ? mean(rankTasks.map((task) => {
      const ordered = task.ordered ?? task.accepted;
      const ideal = ordered.map((_, index) => ordered.length - index);
      const gain = rowById.get(task.id).rankingFull.map((id) => ideal[ordered.indexOf(id)] ?? 0);
      return discountedGain(gain) / discountedGain(ideal);
    })) : null;
    const categories = [...new Set(taskList.map((task) => task.category))];
    const pages = [...new Set(taskList.map((task) => task.page))];
    const latencies = rows.map((row) => row.ms).filter((value) => typeof value === "number" && Number.isFinite(value));
    const poolMisses = method.pool ? answerableTasks
      .filter((task) => !method.pool(entries[task.id]).some((id) => task.accepted.includes(id)))
      .map((task) => ({ taskId: task.id, accepted: task.accepted, top5: method.pool(entries[task.id]).slice(0, 5) })) : null;
    result[method.key] = {
      overall: {
        cases: rows.length,
        correct: rows.filter((row) => row.correct).length,
        accuracy: rows.filter((row) => row.correct).length / rows.length,
        answerable: { correct: answerableRows.filter((row) => row.correct).length, total: answerableRows.length },
        noMatch: { correct: noMatchRows.filter((row) => row.correct).length, total: noMatchRows.length },
        wrongSelections: rows.filter((row) => row.wrongSelection).length,
        missedMatches: rows.filter((row) => row.missedMatch).length,
        abstentions: rows.filter((row) => row.chosen == null).length,
      },
      quality: {
        forcedTop1: { correct: answerableRows.filter((row) => row.forcedTop1).length, total: answerableRows.length },
        recallAt3: { correct: answerableRows.filter((row) => row.recallAt3).length, total: answerableRows.length },
        recallAt5: { correct: answerableRows.filter((row) => row.recallAt5).length, total: answerableRows.length },
        mrr: mean(answerableRows.map((row) => row.reciprocalRank)),
        ndcg, ndcgCases: rankTasks.length,
        poolRecallAt16: poolMisses ? { correct: answerableTasks.length - poolMisses.length, total: answerableTasks.length } : null,
        poolMisses,
      },
      latency: {
        samples: latencies.length, meanMs: round(mean(latencies), 2),
        p50Ms: round(percentile(latencies, 0.5), 2), p95Ms: round(percentile(latencies, 0.95), 2),
        minMs: round(Math.min(...latencies), 2), maxMs: round(Math.max(...latencies), 2),
      },
      byCategory: Object.fromEntries(categories.map((category) => {
        const group = rows.filter((row) => row.category === category);
        const correct = group.filter((row) => row.correct).length;
        return [category, { correct, total: group.length, rate: correct / group.length }];
      })),
      byPage: Object.fromEntries(pages.map((page) => {
        const group = rows.filter((row) => row.page === page);
        const correct = group.filter((row) => row.correct).length;
        return [page, { correct, total: group.length, rate: correct / group.length }];
      })),
      rows: rows.map(({ rankingFull, ...row }) => row),
    };
  }
  return result;
}

function confidenceSweepFor(taskList, entries, key) {
  const thresholds = [0, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
  return thresholds.map((threshold) => {
    let correct = 0, answerableCorrect = 0, answerableTotal = 0, noMatchCorrect = 0, noMatchTotal = 0, falseSelections = 0, abstentions = 0;
    for (const task of taskList) {
      const arm = entries[task.id].onejev[key];
      const chosen = arm.confidence < threshold ? null : arm.chosenId;
      const accepted = task.accepted;
      if (chosen == null) abstentions += 1;
      if (accepted.length) {
        answerableTotal += 1;
        if (chosen != null && accepted.includes(chosen)) { correct += 1; answerableCorrect += 1; }
        else if (chosen != null) falseSelections += 1;
      } else {
        noMatchTotal += 1;
        if (chosen == null) { correct += 1; noMatchCorrect += 1; }
        else falseSelections += 1;
      }
    }
    return { threshold, correct, answerableCorrect, answerableTotal, noMatchCorrect, noMatchTotal, falseSelections, abstentions };
  });
}

const capturedPages = await capturePages();
const pageById = new Map(capturedPages.map((page) => [page.id, page]));
const preparedDataUrls = new Map(capturedPages.map((page) => [page.id, page.preparedDataUrl]));

const buildTasks = (source) => source.map((task) => {
  const page = pageById.get(task.page);
  assert(page, `Unknown page ${task.page} for task ${task.id}`);
  const accepted = task.accepted ?? [];
  const ordered = task.ordered?.length ? task.ordered : accepted;
  return { ...task, accepted, ordered, slate: buildSlate(task, page) };
});
const textTasks = buildTasks(fixture.tasks).map((task) => ({ ...task, suite: "text" }));
const visualTasks = buildTasks(fixture.visualTasks).map((task) => ({ ...task, suite: "visual" }));
assert.equal(textTasks.length, 48, "Expected 48 complex-page tasks");
assert.equal(visualTasks.length, 16, "Expected 16 visual tasks");
const allTasks = [...textTasks, ...visualTasks];

const workerPages = capturedPages.map((page) => ({
  id: page.id, title: page.title, units: page.units,
  tasks: allTasks.filter((task) => task.page === page.id).map((task) => ({
    id: task.id, suite: task.suite, query: task.query, purpose: task.purpose, category: task.category,
    accepted: task.accepted, ordered: task.ordered, slate: task.slate,
  })),
}));

console.error("Running Snowflake Arctic Embed XS worker...");
const snowflakeRaw = execFileSync(process.execPath, [
  "--experimental-transform-types", "--disable-warning=ExperimentalWarning",
  join(here, "snowflake_worker.mjs"),
], {
  cwd: root, input: JSON.stringify({ pages: workerPages }), encoding: "utf8",
  maxBuffer: 128 * 1024 * 1024, stdio: ["pipe", "pipe", "inherit"],
});
const snowflake = JSON.parse(snowflakeRaw);

const localAppData = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || "", "AppData", "Local");
let oneJevModelDir = process.env.ONEJEV_MODEL_DIR || join(localAppData, "Benson", "Models", "OneJev", "OneJev1.6-0.8B");
if (!existsSync(join(oneJevModelDir, "model.safetensors")) && existsSync(join(oneJevModelDir, "OneJev1.6-0.8B", "model.safetensors"))) {
  oneJevModelDir = join(oneJevModelDir, "OneJev1.6-0.8B");
}
const oneJevPython = process.env.ONEJEV_PYTHON || join(localAppData, "Benson", "Runtime", "onejev", "venv", "Scripts", "python.exe");
assert(existsSync(join(oneJevModelDir, "model.safetensors")) && existsSync(join(oneJevModelDir, "config.json")),
  `Full multimodal OneJev1.6-0.8B model not found at ${oneJevModelDir}. This benchmark never downloads it; set ONEJEV_MODEL_DIR to the folder holding model.safetensors.`);
assert(existsSync(oneJevPython), `Local OneJev Python runtime not found at ${oneJevPython}. Set ONEJEV_PYTHON if it lives elsewhere.`);

const { jobs, mappings } = buildOneJevJobs(snowflake, textTasks, visualTasks, pageById, preparedDataUrls);
const oneJevThreads = Number(process.env.ONEJEV_THREADS || 12);
const oneJevWorker = process.env.ONEJEV_WORKER ? resolve(process.cwd(), process.env.ONEJEV_WORKER) : join(here, "onejev_worker.py");
const oneJevWorkerArgs = (process.env.ONEJEV_WORKER_ARGS || "").split(/\s+/).filter(Boolean);
console.error(`Running OneJev1.6-0.8B worker: ${jobs.length} decisions (${textTasks.length} complex text + ${visualTasks.length} visual), ${oneJevThreads} threads, ${relative(root, oneJevWorker)}...`);
const oneJevStarted = performance.now();
const oneJevRaw = execFileSync(oneJevPython, [oneJevWorker, ...oneJevWorkerArgs], {
  cwd: root,
  input: JSON.stringify({ model_dir: oneJevModelDir, threads: oneJevThreads, jobs }),
  encoding: "utf8", maxBuffer: 128 * 1024 * 1024, stdio: ["pipe", "pipe", "inherit"], timeout: 900000,
  env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" },
});
const oneJevWallMs = performance.now() - oneJevStarted;
const oneJev = JSON.parse(oneJevRaw);
const oneJevResultById = new Map(oneJev.results.map((result) => [result.id, result]));

const scoreMap = (rows) => Object.fromEntries(rows.map((row) => [row.id, {
  score: round(row.score, 4), lexical: row.lexical == null ? null : round(row.lexical, 4),
  embedding: row.embedding == null ? null : round(row.embedding, 4),
}]));

const entries = {};
for (const task of textTasks) {
  const sf = snowflake.pages[task.page].tasks[task.id];
  entries[task.id] = {
    suite: "text",
    snowflake: {
      slate: { ranking: sf.slate.ranked, scores: scoreMap(sf.slate.results), ms: sf.slate.ms },
      slateReversed: { ranking: sf.slateReversed.ranked, scores: scoreMap(sf.slateReversed.results), ms: sf.slateReversed.ms },
      full: { ranking: sf.full.ranked, scores: scoreMap(sf.full.results), ms: sf.full.ms },
      lexical: { ranking: sf.lexical.ranked, scores: scoreMap(sf.lexical.results), ms: sf.lexical.ms },
      lexicalSlate: { ranking: sf.lexicalSlate.ranked, scores: scoreMap(sf.lexicalSlate.results), ms: sf.lexicalSlate.ms },
    },
    onejev: {
      slate: resolveOneJevArm(oneJevResultById.get(`${task.id}:slate`), mappings.get(`${task.id}:slate`)),
      slateReverse: resolveOneJevArm(oneJevResultById.get(`${task.id}:slateReverse`), mappings.get(`${task.id}:slateReverse`)),
      snowflakeFull: resolveOneJevArm(oneJevResultById.get(`${task.id}:snowflakeFull`), mappings.get(`${task.id}:snowflakeFull`)),
      lexicalFull: resolveOneJevArm(oneJevResultById.get(`${task.id}:lexicalFull`), mappings.get(`${task.id}:lexicalFull`)),
      imageSlate: resolveOneJevArm(oneJevResultById.get(`${task.id}:imageSlate`), mappings.get(`${task.id}:imageSlate`)),
    },
  };
}
for (const task of visualTasks) {
  const sf = snowflake.pages[task.page].tasks[task.id];
  entries[task.id] = {
    suite: "visual",
    snowflake: {
      slate: { ranking: sf.slate.ranked, scores: scoreMap(sf.slate.results), ms: sf.slate.ms },
      full: { ranking: sf.full.ranked, scores: scoreMap(sf.full.results), ms: sf.full.ms },
      lexical: { ranking: sf.lexical.ranked, scores: scoreMap(sf.lexical.results), ms: sf.lexical.ms },
    },
    onejev: {
      slate: resolveOneJevArm(oneJevResultById.get(`${task.id}:textSlate`), mappings.get(`${task.id}:textSlate`)),
      imageSlate: resolveOneJevArm(oneJevResultById.get(`${task.id}:imageSlate`), mappings.get(`${task.id}:imageSlate`)),
    },
  };
}

const TEXT_METHODS = [
  { key: "snowflake-slate", label: "Snowflake · slate", family: "snow", description: "Current embedded Snowflake + lexical ranker on the curated candidate slate.", get: (entry) => forcedArm(entry.snowflake.slate) },
  { key: "onejev-slate", label: "OneJev · slate", family: "one", description: "OneJev1.6-0.8B (text only) on the same curated candidate slate.", get: (entry) => oneJevArm(entry.onejev.slate) },
  { key: "onejev-image-slate", label: "OneJev + screenshot · slate", family: "one", description: "OneJev1.6-0.8B with the production-sized page screenshot plus the same curated slate.", get: (entry) => oneJevArm(entry.onejev.imageSlate) },
  { key: "snowflake-full", label: "Snowflake · full page", family: "snow", description: "Current production ranker over every extracted page unit.", get: (entry) => forcedArm(entry.snowflake.full), pool: (entry) => entry.snowflake.full.ranking },
  { key: "snowflake+onejev", label: "Snowflake → OneJev", family: "one", description: "Snowflake retrieves the top 16 units; OneJev1.6-0.8B makes the final text-only choice.", get: (entry) => { const arm = entry.onejev.snowflakeFull; return { ranking: arm.ranking, chosen: arm.chosenId, ms: entry.snowflake.full.ms + arm.elapsedMs }; }, pool: (entry) => entry.snowflake.full.ranking },
  { key: "lexical-full", label: "Lexical · full page", family: "neutral", description: "Simple token-overlap lexical ranking over every page unit, for context.", get: (entry) => forcedArm(entry.snowflake.lexical), pool: (entry) => entry.snowflake.lexical.ranking },
  { key: "lexical+onejev", label: "Lexical → OneJev", family: "neutral", description: "Lexical retrieval top 16; OneJev1.6-0.8B makes the final text-only choice.", get: (entry) => { const arm = entry.onejev.lexicalFull; return { ranking: arm.ranking, chosen: arm.chosenId, ms: entry.snowflake.lexical.ms + arm.elapsedMs }; }, pool: (entry) => entry.snowflake.lexical.ranking },
];
const VISUAL_METHODS = [
  { key: "snowflake-slate", label: "Snowflake · slate (text only)", family: "snow", description: "Current embedded ranker on the visual slate; it cannot read the screenshot.", get: (entry) => forcedArm(entry.snowflake.slate) },
  { key: "onejev-text-slate", label: "OneJev · text only", family: "neutral", description: "OneJev1.6-0.8B on the same visual candidates without the screenshot.", get: (entry) => oneJevArm(entry.onejev.slate) },
  { key: "onejev-image-slate", label: "OneJev + screenshot", family: "one", description: "OneJev1.6-0.8B with the production-sized screenshot.", get: (entry) => oneJevArm(entry.onejev.imageSlate) },
];

const summaryMethods = summarizeSuite(textTasks, TEXT_METHODS, entries);
const summaryVisual = summarizeSuite(visualTasks, VISUAL_METHODS, entries);
const orderSensitivity = textTasks.map((task) => {
  const entry = entries[task.id];
  const sfSameTop = (entry.snowflake.slate.ranking[0] ?? null) === (entry.snowflake.slateReversed.ranking[0] ?? null);
  const sfSameRanking = JSON.stringify(entry.snowflake.slate.ranking) === JSON.stringify(entry.snowflake.slateReversed.ranking);
  const ojChosen = entry.onejev.slate.chosenId ?? null;
  const ojRevChosen = entry.onejev.slateReverse.chosenId ?? null;
  return { taskId: task.id, snowflakeTopSame: sfSameTop, snowflakeRankingSame: sfSameRanking, onejevSameDecision: ojChosen === ojRevChosen, onejevChosen: ojChosen, onejevReversedChosen: ojRevChosen };
});

const jsonPaths = (file, base = root) => relative(base, file).replaceAll("\\", "/");
const modelFiles = oneJev.model.files;
const results = {
  generatedAt: new Date().toISOString(),
  environment: {
    os: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model, logicalCpus: cpus().length,
    totalMemoryGiB: round(totalmem() / 1073741824, 1), node: process.version,
    browserExecutable: jsonPaths(findBrowser() || ""), python: oneJev.environment.python, oneJevWallMs: round(oneJevWallMs, 1),
    viewport: fixture.viewport,
  },
  fixture: {
    file: "benchmarks/decision-models/fixtures.json",
    taskCount: textTasks.length, visualTaskCount: visualTasks.length,
    categories: [...new Set(textTasks.map((task) => task.category))],
    visualCategories: [...new Set(visualTasks.map((task) => task.category))],
    pages: capturedPages.map((page) => ({
      id: page.id, title: page.title, description: page.description, file: page.file,
      unitCount: page.units.length, screenshot: page.screenshot, screenshotBytes: page.screenshotBytes,
      preparedScreenshot: page.preparedScreenshot, preparedWidth: page.preparedWidth, preparedHeight: page.preparedHeight,
      preparedBytes: page.preparedBytes, scrollHeight: page.scrollHeight, bodyTextLength: page.bodyTextLength,
    })),
  },
  models: {
    onejev: {
      label: "OneJev1.6-0.8B (full multimodal checkpoint, BF16 Transformers)",
      id: oneJev.model.id, localId: oneJev.model.local_id,
      parameters: "0.8B + Qwen3.5 vision tower",
      path: oneJev.model.dir, fileBytes: oneJev.model.file_bytes, fileMiB: round(oneJev.model.file_bytes / 1048576, 1),
      weightsBytes: oneJev.model.weights_bytes, weightsMiB: round(oneJev.model.weights_bytes / 1048576, 1),
      dtype: oneJev.model.dtype, quantization: oneJev.model.quantization,
      architecture: oneJev.model.architecture, modelType: oneJev.model.model_type,
      visionSupported: oneJev.model.vision_supported, modalities: oneJev.model.modalities, slotLabels: oneJev.model.slot_labels,
      importMs: round(oneJev.import_ms, 1), processorMs: round(oneJev.processor_ms, 1), modelLoadMs: round(oneJev.model_load_ms, 1),
      loadMs: round(oneJev.load_ms, 1), loadPlusImportMs: round(oneJev.load_plus_import_ms, 1),
      firstInferenceMs: oneJev.first_inference_ms, warmupTextMs: oneJev.warmup_text_ms, warmupImageMs: oneJev.warmup_image_ms,
      rssAfterLoadMiB: oneJev.rss_after_load_mb, rssAfterInferenceMiB: oneJev.rss_after_inference_mb, peakRssMiB: oneJev.peak_rss_mb,
      threads: oneJevThreads, environment: oneJev.environment,
      worker: relative(root, oneJevWorker).replaceAll("\\", "/"),
      optimizations: oneJev.optimizations ?? [],
      cache: oneJev.cache ?? null,
      exactRecomputes: oneJev.exact_recomputes ?? null,
      files: Object.keys(modelFiles),
    },
    snowflake: {
      label: "Snowflake Arctic Embed XS q8 + lexical blend (text only)",
      id: snowflake.model.id, parameters: "22.6M (384 dimensions, q8 ONNX)",
      path: relative(root, snowflake.model.path).replaceAll("\\", "/"),
      fileBytes: snowflake.model.fileBytes, fileMiB: round(snowflake.model.fileBytes / 1048576, 2),
      dtype: snowflake.model.dtype, loadMs: round(snowflake.loadMs, 1), firstInferenceMs: round(snowflake.firstInferenceMs, 1),
      backgroundRssMiB: round(snowflake.backgroundRss / 1048576, 1), loadedRssMiB: round(snowflake.loadedRss / 1048576, 1),
      afterInferenceRssMiB: round(snowflake.afterInferenceRss / 1048576, 1), peakRssMiB: round(snowflake.peakRssKiB / 1024, 1),
      visionSupported: false, runtimeVersion: snowflake.environment.runtimeVersion, sessionOptions: snowflake.environment.session_options,
      pageIndexMs: Object.fromEntries(Object.entries(snowflake.pages).map(([page, data]) => [page, round(data.coldIndexMs, 2)])),
    },
  },
  capabilities: {
    screenshotsCaptured: capturedPages.length,
    visualTestable: true,
    screenshotPipeline: { maxPixels: 110592, minSide: 280, maxSide: 768, jpegQuality: 0.45, maxBytes: 200000 },
    model: "The full OmniJev/OneJev1.6-0.8B checkpoint is loaded in place with its Qwen3.5 vision tower. The benchmark sends the same production-sized JPEG the extension sends for Jev image decisions.",
    imageHandling: "Each visual question is evaluated twice: text only without the image reference, and multimodal with <image:1> plus the prepared screenshot.",
    note: "Snowflake Arctic Embed XS is text-only; its visual-suite result is a text baseline, not an image model.",
  },
  methods: {
    text: Object.fromEntries(TEXT_METHODS.map(({ key, label, family, description }) => [key, { label, family, description }])),
    visual: Object.fromEntries(VISUAL_METHODS.map(({ key, label, family, description }) => [key, { label, family, description }])),
  },
  tasks: textTasks,
  visualTasks,
  entries,
  summary: {
    methods: summaryMethods,
    visualMethods: summaryVisual,
    orderSensitivity: {
      snowflakeSlateTop1Same: orderSensitivity.filter((row) => row.snowflakeTopSame).length,
      snowflakeSlateRankingSame: orderSensitivity.filter((row) => row.snowflakeRankingSame).length,
      onejevSlateSameDecision: orderSensitivity.filter((row) => row.onejevSameDecision).length,
      total: orderSensitivity.length,
      rows: orderSensitivity,
    },
    confidenceSweep: {
      "onejev-slate": confidenceSweepFor(textTasks, entries, "slate"),
      "onejev-image-slate": confidenceSweepFor(textTasks, entries, "imageSlate"),
    },
  },
};

const outFile = process.env.ONEJEV_BENCH_OUT ? resolve(process.cwd(), process.env.ONEJEV_BENCH_OUT) : join(outDir, "results.json");
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(results, null, 2)}\n`, "utf8");
console.error(`Wrote ${relative(root, outFile)}`);
console.log(JSON.stringify({
  results: relative(root, outFile), tasks: textTasks.length, visualTasks: visualTasks.length, pages: capturedPages.length,
  fastSummary: Object.fromEntries(Object.entries(summaryMethods).map(([method, data]) => [method, {
    correct: `${data.overall.correct}/${data.overall.cases}`,
    answerable: `${data.overall.answerable.correct}/${data.overall.answerable.total}`,
    noMatch: `${data.overall.noMatch.correct}/${data.overall.noMatch.total}`,
    wrongSelections: data.overall.wrongSelections,
    forcedTop1: `${data.quality.forcedTop1.correct}/${data.quality.forcedTop1.total}`,
    mrr: round(data.quality.mrr, 3), ndcg: round(data.quality.ndcg, 3),
    p50Ms: data.latency.p50Ms, p95Ms: data.latency.p95Ms,
  }])),
  visualSummary: Object.fromEntries(Object.entries(summaryVisual).map(([method, data]) => [method, {
    correct: `${data.overall.correct}/${data.overall.cases}`,
    answerable: `${data.overall.answerable.correct}/${data.overall.answerable.total}`,
    noMatch: `${data.overall.noMatch.correct}/${data.overall.noMatch.total}`,
    forcedTop1: `${data.quality.forcedTop1.correct}/${data.quality.forcedTop1.total}`,
    p50Ms: data.latency.p50Ms, p95Ms: data.latency.p95Ms,
  }])),
}, null, 2));
