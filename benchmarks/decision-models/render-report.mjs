#!/usr/bin/env node
/** Render reports/onejev-vs-snowflake/report.html from results.json + screenshots. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const outDir = join(root, "reports", "onejev-vs-snowflake");
const resultsPath = join(outDir, "results.json");
const data = JSON.parse(readFileSync(resultsPath, "utf8"));
const previousPath = join(outDir, "results-onnx-int8.json");
const previous = existsSync(previousPath) ? JSON.parse(readFileSync(previousPath, "utf8")) : null;

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const pct = (part, total, digits = 1) => total ? `${(100 * part / total).toFixed(digits)}%` : "—";
const num = (value, digits = 1) => value == null ? "—" : Number(value).toFixed(digits);
const ms = (value) => value == null ? "—" : value >= 100 ? `${Math.round(value)} ms` : `${Number(value).toFixed(1)} ms`;
const ratio = (a, b) => b ? `${(a / b).toFixed(1)}×` : "—";
const signedPp = (a, aTotal, b, bTotal) => {
  const delta = 100 * (a / aTotal - b / bTotal);
  return `${delta >= 0 ? "+" : ""}${delta.toFixed(1)} pp`;
};
const dataUri = (relativePath) => {
  const file = join(outDir, relativePath.replace(/^reports\/onejev-vs-snowflake\//, ""));
  return existsSync(file) ? `data:image/jpeg;base64,${readFileSync(file).toString("base64")}` : "";
};

const M = data.summary.methods;
const V = data.summary.visualMethods;
const meta = data.methods.text;
const vmeta = data.methods.visual;
const one = data.models.onejev;
const sf = data.models.snowflake;
const order = data.summary.orderSensitivity;
const sweep = data.summary.confidenceSweep["onejev-slate"];
const sweepImage = data.summary.confidenceSweep["onejev-image-slate"];
const taskById = new Map([...data.tasks, ...data.visualTasks].map((task) => [task.id, task]));
const pageById = new Map(data.fixture.pages.map((page) => [page.id, page]));

const textMethods = Object.keys(meta).map((key) => ({ key, ...meta[key] }));
const visualMethods = Object.keys(vmeta).map((key) => ({ key, ...vmeta[key] }));
const sfSlate = M["snowflake-slate"];
const ojSlate = M["onejev-slate"];
const ojImageSlate = M["onejev-image-slate"];
const sfFull = M["snowflake-full"];
const hybrid = M["snowflake+onejev"];
const lexFull = M["lexical-full"];
const lexOj = M["lexical+onejev"];
const vSnow = V["snowflake-slate"];
const vText = V["onejev-text-slate"];
const vImage = V["onejev-image-slate"];

function statusCell(row) {
  if (row.correct) return `<span class="mark ok">✓</span> <span class="chosen">${esc(row.chosen ?? "abstain")}</span>`;
  return `<span class="mark bad">✗</span> <span class="chosen">${esc(row.chosen ?? "abstain")}</span>`;
}

function accuracyRow(method, summary, methodMeta) {
  const s = summary[method.key];
  const totalRate = s.overall.accuracy;
  const ansRate = s.overall.answerable.total ? s.overall.answerable.correct / s.overall.answerable.total : 0;
  const noRate = s.overall.noMatch.total ? s.overall.noMatch.correct / s.overall.noMatch.total : 0;
  return `<tr>
    <th scope="row"><span class="swatch ${methodMeta.family}"></span>${esc(methodMeta.label)}<small>${esc(methodMeta.description)}</small></th>
    <td class="bar-cell"><div class="bar-track"><span class="bar ${methodMeta.family}" style="width:${(totalRate * 100).toFixed(1)}%"></span></div><b>${s.overall.correct}/${s.overall.cases}</b> <span>${pct(s.overall.correct, s.overall.cases)}</span></td>
    <td class="bar-cell"><div class="bar-track subtle"><span class="bar ${methodMeta.family}" style="width:${(ansRate * 100).toFixed(1)}%"></span></div><b>${s.overall.answerable.correct}/${s.overall.answerable.total}</b> <span>${pct(s.overall.answerable.correct, s.overall.answerable.total)}</span></td>
    <td class="bar-cell"><div class="bar-track subtle"><span class="bar ${methodMeta.family}" style="width:${(noRate * 100).toFixed(1)}%"></span></div><b>${s.overall.noMatch.correct}/${s.overall.noMatch.total}</b> <span>${pct(s.overall.noMatch.correct, s.overall.noMatch.total)}</span></td>
    <td class="num">${s.overall.wrongSelections}</td>
    <td class="num">${s.overall.missedMatches}</td>
    <td class="num">${s.quality.mrr == null ? "—" : s.quality.mrr.toFixed(3)}</td>
    <td class="num">${s.quality.ndcg == null ? "—" : s.quality.ndcg.toFixed(3)}</td>
  </tr>`;
}

function visualBarRow(methodKey, summary, color) {
  const s = summary[methodKey];
  const rate = s.overall.accuracy;
  return `<div class="vis-score ${color}">
    <span class="vis-label">${esc(vmeta[methodKey]?.label ?? methodKey)}</span>
    <strong>${s.overall.correct}/${s.overall.cases}</strong>
    <span class="vis-pct">${pct(s.overall.correct, s.overall.cases)}</span>
    <div class="bar-track"><span class="bar ${color}" style="width:${(rate * 100).toFixed(1)}%"></span></div>
  </div>`;
}

const textCategories = data.fixture.categories;
const visualCategories = data.fixture.visualCategories;
const heatMethods = ["snowflake-slate", "onejev-slate", "onejev-image-slate", "snowflake+onejev"]
  .map((key) => [key, meta[key].label]);
function heatClass(rate) {
  if (rate >= 0.99) return "h4";
  if (rate >= 0.8) return "h3";
  if (rate >= 0.6) return "h2";
  if (rate >= 0.4) return "h1";
  return "h0";
}
const heatRows = textCategories.map((category) => {
  const cells = heatMethods.map(([key]) => {
    const cell = M[key].byCategory[category];
    return `<td class="heat ${heatClass(cell.rate)}"><b>${cell.correct}/${cell.total}</b><span>${pct(cell.correct, cell.total, 0)}</span></td>`;
  }).join("");
  const count = M["snowflake-slate"].byCategory[category].total;
  return `<tr><th scope="row">${esc(category)}<span class="count">${count} ${count === 1 ? "task" : "tasks"}</span></th>${cells}</tr>`;
}).join("");

const visualHeatRows = visualCategories.map((category) => {
  const cells = [
    ["snowflake-slate", vSnow],
    ["onejev-text-slate", vText],
    ["onejev-image-slate", vImage],
  ].map(([key, summary]) => {
    const cell = summary.byCategory[category];
    return `<td class="heat ${heatClass(cell.rate)}"><b>${cell.correct}/${cell.total}</b><span>${pct(cell.correct, cell.total, 0)}</span></td>`;
  }).join("");
  const count = vImage.byCategory[category].total;
  return `<tr><th scope="row">${esc(category)}<span class="count">${count} ${count === 1 ? "task" : "tasks"}</span></th>${cells}</tr>`;
}).join("");

const latencyMax = Math.max(...textMethods.map((method) => M[method.key].latency.p95Ms ?? 1), 1);
const latencyRows = textMethods.map((method) => {
  const l = M[method.key].latency;
  const width50 = Math.max(1.5, Math.log10((l.p50Ms ?? 1) + 1) / Math.log10(latencyMax + 1) * 100);
  const width95 = Math.max(1.5, Math.log10((l.p95Ms ?? 1) + 1) / Math.log10(latencyMax + 1) * 100);
  const widthExtra = Math.max(0, width95 - width50);
  return `<div class="lat-row">
    <div class="lat-label"><span class="swatch ${method.family}"></span>${esc(method.label)}</div>
    <div class="lat-bars" aria-label="${esc(method.label)} latency p50 and p95">
      <span class="lat-bar ${method.family}" style="width:${width50.toFixed(1)}%"></span>
      <span class="lat-bar light ${method.family}" style="width:${widthExtra.toFixed(1)}%; left:${width50.toFixed(1)}%"></span>
    </div>
    <div class="lat-value"><b>${ms(l.p50Ms)}</b><span>p95 ${ms(l.p95Ms)}</span></div>
  </div>`;
}).join("");

function sweepChart(points) {
  const W = 760, H = 280, pad = { l: 44, r: 24, t: 20, b: 44 };
  const innerW = W - pad.l - pad.r, innerH = H - pad.t - pad.b;
  const xMax = 0.9;
  const x = (t) => pad.l + (t / xMax) * innerW;
  const y = (v) => pad.t + innerH - (v / 48) * innerH;
  const line = (key) => points.map((point) => `${x(point.threshold).toFixed(1)},${y(point[key]).toFixed(1)}`).join(" ");
  const grid = [0, 12, 24, 36, 48].map((v) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="chart-grid"/><text x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end" class="chart-axis">${v}</text>`).join("");
  const xticks = [0, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9].map((t) => `<text x="${x(t).toFixed(1)}" y="${H - 16}" text-anchor="middle" class="chart-axis">${t}</text><line x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="${pad.t}" y2="${H - pad.b}" class="chart-grid vertical"/>`).join("");
  const dots = (key, cls) => points.map((point) => `<circle cx="${x(point.threshold).toFixed(1)}" cy="${y(point[key]).toFixed(1)}" r="4" class="${cls}"><title>threshold ${point.threshold}: ${key} ${point[key]}</title></circle>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="OneJev accuracy, false selections and abstentions as confidence threshold changes">
    ${grid}${xticks}
    <polyline points="${line("correct")}" fill="none" stroke="var(--one)" stroke-width="3"/>
    <polyline points="${line("falseSelections")}" fill="none" stroke="var(--snow)" stroke-width="3"/>
    <polyline points="${line("abstentions")}" fill="none" stroke="var(--muted)" stroke-width="2" stroke-dasharray="6 6"/>
    ${dots("correct", "dot one")}${dots("falseSelections", "dot snow")}${dots("abstentions", "dot muted")}
    <text x="${pad.l}" y="14" class="chart-label"><tspan fill="var(--one)">● correct decisions</tspan>  <tspan fill="var(--snow)">● false selections</tspan>  <tspan fill="var(--muted)">● abstentions</tspan></text>
    <text x="${W / 2}" y="${H - 2}" text-anchor="middle" class="chart-axis">confidence threshold (abstain below)</text>
  </svg>`;
}

const visualTaskRows = data.visualTasks.map((task) => {
  const sSnow = V["snowflake-slate"].rows.find((row) => row.taskId === task.id);
  const sText = V["onejev-text-slate"].rows.find((row) => row.taskId === task.id);
  const sImage = V["onejev-image-slate"].rows.find((row) => row.taskId === task.id);
  const confidence = data.entries[task.id].onejev.imageSlate.confidence ?? 0;
  return `<tr>
    <td><code>${esc(task.id)}</code><small>${esc(task.category)}</small></td>
    <td>${esc(task.query)}</td>
    <td><code>${esc(task.accepted.length ? task.accepted.join(", ") : "abstain")}</code></td>
    <td>${statusCell(sSnow)}</td>
    <td>${statusCell(sText)}</td>
    <td>${statusCell(sImage)}</td>
    <td class="num">${confidence.toFixed(2)}</td>
  </tr>`;
}).join("");

const textExplorerRows = data.tasks.map((task) => {
  const sSlate = M["snowflake-slate"].rows.find((row) => row.taskId === task.id);
  const oSlate = M["onejev-slate"].rows.find((row) => row.taskId === task.id);
  const oImage = M["onejev-image-slate"].rows.find((row) => row.taskId === task.id);
  const hyb = M["snowflake+onejev"].rows.find((row) => row.taskId === task.id);
  const confidence = data.entries[task.id].onejev.slate.confidence ?? 0;
  const failedAny = !(sSlate.correct && oSlate.correct && oImage.correct && hyb.correct);
  return `<tr data-category="${esc(task.category)}" data-page="${esc(task.page)}" data-fail="${failedAny ? "1" : "0"}">
    <td><code>${esc(task.id)}</code><small>${esc(task.category)} · ${esc(task.page)}</small></td>
    <td>${esc(task.query)}</td>
    <td><code>${esc(task.accepted.length ? task.accepted.join(", ") : "abstain")}</code></td>
    <td>${statusCell(sSlate)}</td>
    <td>${statusCell(oSlate)}</td>
    <td>${statusCell(oImage)}</td>
    <td>${statusCell(hyb)}</td>
    <td class="num">${confidence.toFixed(2)}</td>
  </tr>`;
}).join("");

const screenshotCard = (page) => `<figure class="shot">
  <div class="shot-pair">
    <div class="shot-frame"><img src="${dataUri(page.screenshot)}" alt="Full viewport capture of ${esc(page.title)}"></div>
    <div class="shot-prep"><img src="${dataUri(page.preparedScreenshot)}" alt="Production-sized ${page.preparedWidth}x${page.preparedHeight} JPEG sent to OneJev for ${esc(page.title)}"></div>
  </div>
  <figcaption><b>${esc(page.title)}</b><span>${page.unitCount} units · full viewport at left, actual ${page.preparedWidth}×${page.preparedHeight} JPEG OneJev received at right (${num(page.preparedBytes / 1024)} KiB). ${esc(page.description)}</span></figcaption>
</figure>`;

const visualPage = pageById.get("visual-workspace");
const textPages = data.fixture.pages.filter((page) => page.id !== "visual-workspace");
const visualGallery = screenshotCard(visualPage);
const textGallery = textPages.map(screenshotCard).join("");

const previousNote = previous ? `<div class="prev-card">
  <h3>Compared with the earlier text-only ONNX export</h3>
  <table class="compact"><thead><tr><th>Checkpoint</th><th>Text head-to-head</th><th>Text pipeline</th><th>Visual suite</th><th>Text p50</th><th>Disk</th></tr></thead>
  <tbody>
    <tr><td>onejev1.6-0.8b-onnx-int8 (text decoder only)</td><td>${previous.summary.methods["onejev-slate"].overall.correct}/48</td><td>${previous.summary.methods["snowflake+onejev"].overall.correct}/48</td><td>not supported</td><td>${ms(previous.summary.methods["onejev-slate"].latency.p50Ms)}</td><td>${num(previous.models.onejev.fileMiB)} MiB</td></tr>
    <tr class="current-row"><td>OmniJev/OneJev1.6-0.8B (full BF16, vision tower)</td><td>${ojSlate.overall.correct}/48</td><td>${hybrid.overall.correct}/48</td><td>${vImage.overall.correct}/${vImage.overall.cases}</td><td>${ms(ojSlate.latency.p50Ms)}</td><td>${num(one.fileMiB)} MiB</td></tr>
  </tbody></table>
</div>` : "";

const textFails = M["onejev-slate"].rows.filter((row) => !row.correct).map((row) => `<li><b>${esc(row.taskId)}</b> (${esc(taskById.get(row.taskId).category)}): chose ${esc(row.chosen ?? "abstain")} instead of ${esc(taskById.get(row.taskId).accepted.join(", ") || "abstain")}</li>`).join("");
const visualFails = V["onejev-image-slate"].rows.filter((row) => !row.correct).map((row) => `<li><b>${esc(row.taskId)}</b> (${esc(taskById.get(row.taskId).category)}): chose ${esc(row.chosen ?? "abstain")} instead of ${esc(taskById.get(row.taskId).accepted.join(", ") || "abstain")}</li>`).join("");
const orderFlips = order.rows.filter((row) => !row.onejevSameDecision).map((row) => {
  const task = taskById.get(row.taskId);
  return `<li><b>${esc(row.taskId)}</b> (${esc(task.category)}): original ${esc(row.onejevChosen ?? "abstain")} → reversed ${esc(row.onejevReversedChosen ?? "abstain")}</li>`;
}).join("");
const poolMisses = (sfFull.quality.poolMisses ?? []).map((miss) => `<li><b>${esc(miss.taskId)}</b>: gold ${esc(miss.accepted.join(", "))}, nearest retrieval ${esc(miss.top5.slice(0, 3).join(", "))}</li>`).join("");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OneJev1.6-0.8B vs Snowflake Arctic Embed XS — text and screenshot benchmark</title>
<style>
  :root {
    --ground: #f3efe6; --surface: #fbf9f4; --ink: #18211c; --muted: #5e6a62; --line: #d8d1c3;
    --one: #c94a2d; --snow: #2d6a80; --good: #1f6b4b; --bad: #9a2f26; --neutral: #918b7f;
    --display: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
    --sans: "Segoe UI", ui-sans-serif, system-ui, -apple-system, sans-serif;
    --mono: "Cascadia Mono", Consolas, "SFMono-Regular", Menlo, monospace;
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body { margin: 0; background: var(--ground); color: var(--ink); font: 17px/1.55 var(--sans); -webkit-font-smoothing: antialiased; }
  a { color: var(--snow); text-decoration-thickness: 1px; text-underline-offset: 3px; }
  a:hover { color: var(--one); }
  code { font-family: var(--mono); font-size: .86em; background: #e8e3d8; padding: 2px 5px; border-radius: 3px; }
  h1, h2, h3 { font-family: var(--display); font-weight: 600; letter-spacing: -0.025em; margin: 0; }
  h1 { font-size: clamp(42px, 6vw, 76px); line-height: .96; max-width: 14ch; }
  h2 { font-size: clamp(30px, 3.8vw, 46px); line-height: 1.02; max-width: 24ch; }
  h3 { font-size: 22px; line-height: 1.1; margin-bottom: 8px; }
  p { margin: 0 0 1em; }
  .wrap { width: min(1280px, calc(100% - 64px)); margin: 0 auto; }
  .hero { background: var(--ink); color: #f5f0e6; padding: 38px 0 84px; }
  .hero .wrap { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(340px, .75fr); gap: 48px; align-items: end; }
  .mast { display: flex; justify-content: space-between; align-items: baseline; color: #b8c0b8; font-size: 13px; margin-bottom: 86px; gap: 16px; flex-wrap: wrap; grid-column: 1 / -1; }
  .mast b { color: #f5f0e6; font-weight: 600; }
  .hero .sub { font-size: 19px; line-height: 1.45; color: #cbd3cb; max-width: 54ch; margin-top: 26px; }
  .hero .meta { margin-top: 28px; color: #9fa9a0; font-size: 14px; }
  .hero-score { background: #222d26; padding: 26px 28px; color: #f5f0e6; }
  .score-row { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; padding-bottom: 18px; margin-bottom: 16px; border-bottom: 1px solid #3b4840; }
  .score-row:last-of-type { border-bottom: 0; margin-bottom: 0; padding-bottom: 0; }
  .score-row .score { border-top: 4px solid var(--one); padding-top: 10px; }
  .score-row .score.snow { border-color: var(--snow); }
  .score-row .score strong { display: block; font-family: var(--display); font-size: 52px; line-height: .9; font-weight: 600; letter-spacing: -.04em; }
  .score-row .score span { display: block; color: #b7c1b8; font-size: 12px; margin-top: 7px; line-height: 1.35; }
  .score-head { font-size: 12px; font-weight: 700; color: #9fa9a0; margin-bottom: 8px; text-transform: uppercase; letter-spacing: .08em; }
  .score-delta { color: #f0a088; font-weight: 600; font-size: 14px; margin: 6px 0 18px; }
  section.band { padding: 92px 0 0; }
  .section-head { display: grid; grid-template-columns: minmax(0, .9fr) minmax(0, 1.1fr); gap: 48px; align-items: start; margin-bottom: 38px; }
  .section-head p { color: var(--muted); margin: 6px 0 0; max-width: 60ch; }
  .verdict-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 22px; }
  .verdict { background: var(--surface); padding: 22px 24px 24px; }
  .verdict strong { display: block; font-family: var(--display); font-size: 44px; line-height: .95; letter-spacing: -.03em; margin-bottom: 10px; }
  .verdict span { display: block; color: var(--muted); font-size: 14px; line-height: 1.4; }
  .verdict .hl { color: var(--one); }
  .verdict .hl.snow { color: var(--snow); }
  .callout { background: #29241f; color: #f4efe5; padding: 26px 32px; margin-top: 26px; display: grid; grid-template-columns: 160px 1fr; gap: 26px; align-items: baseline; }
  .callout b { color: #f0a088; font-family: var(--display); font-size: 28px; font-weight: 600; line-height: 1.05; }
  .callout p { margin: 0; color: #d6d0c4; font-size: 16px; }
  .callout code { background: #3a342d; color: #f4efe5; }
  .table-wrap { background: var(--surface); padding: 10px 22px 18px; overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; font-size: 14px; font-variant-numeric: tabular-nums; }
  table.compact { font-size: 13px; }
  th, td { text-align: left; vertical-align: middle; padding: 11px 10px; border-bottom: 1px solid var(--line); }
  thead th { color: var(--muted); font-weight: 600; font-size: 13px; white-space: nowrap; border-bottom: 2px solid var(--ink); }
  tbody th { font-weight: 600; }
  tbody th small { display: block; color: var(--muted); font-weight: 400; margin-top: 3px; max-width: 40ch; line-height: 1.35; }
  tbody tr:last-child td, tbody tr:last-child th { border-bottom: 0; }
  td.num, th.num { text-align: right; white-space: nowrap; }
  .swatch { display: inline-block; width: 10px; height: 10px; margin-right: 7px; vertical-align: 1px; }
  .swatch.one { background: var(--one); } .swatch.snow { background: var(--snow); } .swatch.neutral { background: var(--neutral); }
  .bar-cell { min-width: 150px; white-space: nowrap; }
  .bar-cell b { font-weight: 650; margin-left: 2px; }
  .bar-cell span { color: var(--muted); margin-left: 4px; font-size: 13px; }
  .bar-track { height: 9px; background: #e6e0d4; margin-bottom: 4px; width: 100%; overflow: hidden; }
  .bar-track.subtle { height: 6px; background: #ece7dd; }
  .bar { display: block; height: 100%; }
  .bar.one { background: var(--one); } .bar.snow { background: var(--snow); } .bar.neutral { background: var(--neutral); }
  .split { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, .9fr); gap: 40px; align-items: start; }
  .heat-table td { text-align: center; padding: 11px 8px; border-bottom: 4px solid var(--surface); }
  .heat-table th[scope=row] { border-bottom: 4px solid var(--surface); min-width: 126px; }
  .heat-table th span.count { display: block; color: var(--muted); font-weight: 400; font-size: 12px; margin-top: 2px; }
  .heat-table thead th { border-bottom-width: 2px; text-align: center; }
  .heat b { display: block; font-size: 17px; }
  .heat span { font-size: 12px; color: #4b554e; }
  .heat.h4 { background: #cfe6d6; } .heat.h3 { background: #deeed6; } .heat.h2 { background: #f0edc9; } .heat.h1 { background: #f4ddc9; } .heat.h0 { background: #efc9bf; }
  .notes-list { margin: 0; padding: 0; list-style: none; }
  .notes-list li { padding: 13px 0; border-bottom: 1px solid var(--line); }
  .notes-list li:last-child { border-bottom: 0; }
  .notes-list b { font-weight: 650; }
  .notes-list span { display: block; color: var(--muted); font-size: 14px; margin-top: 2px; }
  .prev-card { background: var(--surface); padding: 20px 22px 12px; margin-top: 22px; overflow-x: auto; }
  .prev-card table.compact { min-width: 640px; }
  .prev-card h3 { font-size: 20px; }
  .prev-card .current-row td { font-weight: 650; background: #f1ecdf; }
  .visual-band { background: #16231d; color: #f4efe5; margin-top: 96px; padding: 78px 0 84px; }
  .visual-band h2 { color: #f7f2e9; max-width: 20ch; }
  .visual-band .section-head p { color: #b8c2b9; }
  .visual-band .section-head { margin-bottom: 30px; }
  .vis-scores { display: grid; grid-template-columns: repeat(3, 1fr); gap: 20px; margin-bottom: 28px; }
  .vis-score { background: #22342b; padding: 22px 24px; }
  .vis-label { display: block; color: #b9c8be; font-size: 13px; min-height: 36px; }
  .vis-score strong { display: block; font-family: var(--display); font-size: 50px; line-height: 1; letter-spacing: -.03em; color: #f5efe2; }
  .vis-pct { display: block; color: #c7d3ca; font-size: 14px; margin: 3px 0 12px; }
  .vis-score .bar-track { background: #31483c; }
  .vis-score.one .bar-track { background: #4b332c; }
  .vis-score.neutral .bar-track { background: #3d463f; }
  .vis-callout { display: grid; grid-template-columns: 190px 1fr; gap: 24px; background: #f2dcd3; color: #2a1a15; padding: 24px 28px; margin: 24px 0 28px; align-items: baseline; }
  .vis-callout b { font-family: var(--display); font-size: 28px; font-weight: 600; line-height: 1.05; color: #a83a20; }
  .vis-callout p { margin: 0; font-size: 15px; }
  .visual-grid { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(0, .95fr); gap: 28px; align-items: start; margin-bottom: 28px; }
  .visual-panel { background: #22342b; padding: 22px 24px; }
  .visual-panel h3 { color: #f4efe5; }
  .visual-panel code { background: #31463a; color: #f4efe5; }
  .visual-band .table-wrap code { background: transparent; color: #3f4a43; }
  .visual-panel p, .visual-panel li { color: #c3d0c7; font-size: 14px; }
  .visual-panel ul { margin: 0; padding-left: 20px; }
  .visual-panel li { margin-bottom: 7px; }
  .visual-panel li b { color: #f4efe5; }
  .visual-band .table-wrap { background: #fbf9f4; color: var(--ink); }
  .visual-band .heat-table td { border-bottom-color: #fbf9f4; }
  .visual-band .heat-table th[scope=row] { border-bottom-color: #fbf9f4; }
  .visual-band .heat-table thead th { border-bottom-color: var(--ink); }
  .visual-band .heat span { color: #4b554e; }
  .shot { margin: 0; background: #22342b; }
  .shot-pair { display: grid; grid-template-columns: 1fr 190px; gap: 0; background: #22342b; align-items: start; }
  .shot-frame { aspect-ratio: 1440 / 1500; overflow: hidden; background: #e9e4d9; }
  .shot-frame img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top; }
  .shot-prep { padding: 14px 12px 0; }
  .shot-prep img { display: block; width: 100%; height: auto; border: 1px solid #3d5247; }
  .shot figcaption { padding: 15px 17px 17px; font-size: 13px; line-height: 1.45; color: #c5cec6; }
  .shot figcaption b { display: block; color: #f4efe5; font-size: 15px; margin-bottom: 3px; }
  .visual-shot-large { max-width: 980px; margin: 0 auto 26px; }
  .visual-shot-large .shot-pair { grid-template-columns: 1.35fr .65fr; }
  .visual-shot-large .shot-frame { aspect-ratio: 1440 / 1500; }
  .shots { display: grid; grid-template-columns: 1fr 1fr; gap: 22px; }
  .visual-band h3.subhead { color: #f4efe5; font-size: 26px; margin: 38px 0 16px; }
  .visual-band .visual-table-wrap { margin: 0 0 28px; }
  .cost-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 22px; }
  .cost-card { background: var(--surface); padding: 26px 28px; }
  .cost-card.one-card { border-top: 4px solid var(--one); } .cost-card.snow-card { border-top: 4px solid var(--snow); }
  .cost-card h3 span { display: block; font-family: var(--sans); font-size: 13px; font-weight: 400; color: var(--muted); margin-top: 4px; letter-spacing: 0; overflow-wrap: anywhere; }
  .metric-list { margin: 18px 0 0; padding: 0; list-style: none; }
  .metric-list li { display: flex; justify-content: space-between; gap: 18px; padding: 8px 0; border-bottom: 1px solid var(--line); font-size: 14px; }
  .metric-list li:last-child { border-bottom: 0; }
  .metric-list span { color: var(--muted); }
  .metric-list b { text-align: right; font-weight: 650; }
  .lat-panel { background: var(--surface); padding: 24px 28px 26px; margin-top: 22px; }
  .lat-row { display: grid; grid-template-columns: 220px minmax(0, 1fr) 150px; gap: 18px; align-items: center; padding: 9px 0; border-bottom: 1px solid var(--line); font-size: 14px; }
  .lat-row:last-child { border-bottom: 0; }
  .lat-label { font-weight: 600; }
  .lat-value { text-align: right; white-space: nowrap; }
  .lat-value b { font-weight: 650; }
  .lat-value span { display: block; color: var(--muted); font-size: 12px; }
  .lat-bars { position: relative; height: 12px; background: #ece7dd; }
  .lat-bar { position: absolute; top: 0; height: 100%; }
  .lat-bar.one { background: var(--one); } .lat-bar.snow { background: var(--snow); } .lat-bar.neutral { background: var(--neutral); }
  .lat-bar.light { opacity: .38; }
  .sweep-panel { background: var(--surface); padding: 26px 28px 22px; display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, .85fr); gap: 30px; align-items: center; }
  .sweep-panel svg { width: 100%; height: auto; display: block; }
  .chart-grid { stroke: #dfd8cb; stroke-width: 1; }
  .chart-grid.vertical { stroke: #ebe5da; stroke-dasharray: 2 4; }
  .chart-axis { fill: var(--muted); font: 12px var(--sans); }
  .chart-label { font: 13px var(--sans); }
  .dot.one { fill: var(--one); } .dot.snow { fill: var(--snow); } .dot.muted { fill: var(--muted); }
  .sweep-copy p { margin-bottom: 12px; }
  .sweep-copy .big { font-family: var(--display); font-size: 30px; line-height: 1.05; }
  .robust-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 18px; margin-bottom: 28px; }
  .robust { background: var(--surface); padding: 20px 22px; }
  .robust strong { display: block; font-family: var(--display); font-size: 36px; line-height: 1; margin-bottom: 7px; }
  .robust span { color: var(--muted); font-size: 13px; line-height: 1.4; display: block; }
  .two-lists { display: grid; grid-template-columns: 1fr 1fr; gap: 26px; }
  .list-box { background: var(--surface); padding: 22px 24px; }
  .list-box h3 { font-size: 20px; margin-bottom: 10px; }
  .list-box ul { margin: 0; padding-left: 20px; color: var(--muted); font-size: 14px; }
  .list-box li { margin-bottom: 7px; }
  .list-box li b { color: var(--ink); }
  .explorer-controls { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; margin-bottom: 16px; }
  .explorer-controls label { display: flex; flex-direction: column; gap: 5px; font-size: 13px; color: var(--muted); }
  select, input[type=search] { font: inherit; font-size: 14px; padding: 8px 10px; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 0; min-width: 150px; }
  input[type=search] { min-width: 250px; }
  .check-label { flex-direction: row !important; align-items: center; gap: 8px !important; padding-bottom: 9px; cursor: pointer; }
  .explorer-wrap { background: var(--surface); padding: 0 18px 12px; max-height: 720px; overflow: auto; }
  .visual-band .explorer-wrap { background: #fbf9f4; }
  .explorer { min-width: 1120px; font-size: 13px; }
  .explorer thead th { position: sticky; top: 0; background: var(--surface); z-index: 1; }
  .explorer td { vertical-align: top; padding: 10px 8px; }
  .explorer td small { display: block; color: var(--muted); margin-top: 3px; }
  .explorer code { background: transparent; padding: 0; font-size: 12px; color: #3f4a43; white-space: nowrap; }
  .mark { font-family: var(--sans); font-weight: 700; }
  .mark.ok { color: var(--good); } .mark.bad { color: var(--bad); }
  .chosen { font-size: 12px; color: var(--muted); white-space: nowrap; }
  .method-notes { display: grid; grid-template-columns: 1fr 1fr; gap: 32px; }
  .method-notes h3 { font-size: 22px; margin-bottom: 10px; }
  .method-notes p, .method-notes li { color: var(--muted); font-size: 15px; }
  .method-notes ul { margin: 0 0 1em; padding-left: 20px; }
  .method-notes li { margin-bottom: 7px; }
  footer { padding: 58px 0 44px; color: var(--muted); font-size: 13px; }
  footer .foot-grid { display: flex; justify-content: space-between; gap: 24px; flex-wrap: wrap; border-top: 2px solid var(--ink); padding-top: 18px; }
  footer b { color: var(--ink); }
  .small { font-size: 13px; color: var(--muted); }
  .cost-grid > *, .visual-grid > *, .method-notes > *, .split > *, .sweep-panel > *, .section-head > *, .verdict-grid > *, .robust-grid > *, .vis-scores > *, .sweep-panel > * { min-width: 0; }
  @media (max-width: 1000px) {
    .wrap { width: min(100% - 40px, 820px); }
    .hero .wrap, .section-head, .split, .sweep-panel, .method-notes, .visual-grid { grid-template-columns: 1fr; }
    .hero .wrap { gap: 34px; }
    .mast { margin-bottom: 46px; }
    .verdict-grid, .robust-grid, .vis-scores { grid-template-columns: 1fr 1fr; }
    .cost-grid, .shots, .two-lists { grid-template-columns: 1fr; }
    .callout, .vis-callout { grid-template-columns: 1fr; gap: 10px; }
    .lat-row { grid-template-columns: 1fr; gap: 6px; }
    .lat-value { text-align: left; display: flex; gap: 10px; align-items: baseline; }
    .lat-value span { display: inline; }
  }
  @media (max-width: 600px) {
    body { font-size: 16px; }
    .wrap { width: min(100% - 28px, 520px); }
    .verdict-grid, .robust-grid, .vis-scores { grid-template-columns: 1fr; }
    .shot-pair, .visual-shot-large .shot-pair { grid-template-columns: 1fr; }
    .shot-prep { max-width: 200px; padding: 12px; }
    section.band { padding-top: 64px; }
    .visual-band { margin-top: 68px; padding: 58px 0 64px; }
    .table-wrap { padding-left: 12px; padding-right: 12px; }
    .explorer-controls label { width: 100%; }
    select, input[type=search] { width: 100%; }
  }
  @media (prefers-reduced-motion: no-preference) {
    .reveal { animation: rise .55s cubic-bezier(.2,.65,.25,1) both; }
    @keyframes rise { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: none; } }
  }
</style>
</head>
<body>
<header class="hero">
  <div class="wrap">
    <div class="mast">
      <span><b>OpenCode Browser</b> · local multimodal decision benchmark</span>
      <span>29 December 2026 · Ryzen 9 8945HS · Windows 11 · CPU inference</span>
    </div>
    <div>
      <h1>OneJev keeps the text lead. Screenshots change the picture.</h1>
      <p class="sub">The updated full <b>OmniJev/OneJev1.6-0.8B</b> checkpoint (BF16, vision tower included) reproduces the text-only result — <b>41/48</b> versus <b>31/48</b> for Snowflake on the complex-page suite — then lifts the new screenshot suite from <b>3/16</b> (text-only OneJev) to <b>11/16</b>. Snowflake scores 3/16 there and cannot read images at all.</p>
      <p class="meta">5 pages · 48 complex text tasks + 16 screenshot tasks · 272 OneJev decisions · 0 model downloads · production-sized 326×339 JPEGs</p>
    </div>
    <aside class="hero-score" aria-label="Headline results">
      <div class="score-head">Complex-page text suite</div>
      <div class="score-row">
        <div class="score"><strong>${ojSlate.overall.correct}/${ojSlate.overall.cases}</strong><span>OneJev1.6-0.8B (text) · ${pct(ojSlate.overall.correct, ojSlate.overall.cases)}</span></div>
        <div class="score snow"><strong>${sfSlate.overall.correct}/${sfSlate.overall.cases}</strong><span>Snowflake + lexical · ${pct(sfSlate.overall.correct, sfSlate.overall.cases)}</span></div>
      </div>
      <div class="score-delta">${signedPp(ojSlate.overall.correct, ojSlate.overall.cases, sfSlate.overall.correct, sfSlate.overall.cases)} more accurate</div>
      <div class="score-head">Screenshot suite</div>
      <div class="score-row">
        <div class="score"><strong>${vImage.overall.correct}/${vImage.overall.cases}</strong><span>OneJev + screenshot · ${pct(vImage.overall.correct, vImage.overall.cases)}</span></div>
        <div class="score snow"><strong>${vSnow.overall.correct}/${vSnow.overall.cases}</strong><span>Snowflake text-only · ${pct(vSnow.overall.correct, vSnow.overall.cases)}</span></div>
      </div>
      <div class="score-delta">${signedPp(vImage.overall.correct, vImage.overall.cases, vSnow.overall.correct, vSnow.overall.cases)} over Snowflake · ${signedPp(vImage.overall.correct, vImage.overall.cases, vText.overall.correct, vText.overall.cases)} over OneJev text-only</div>
    </aside>
  </div>
</header>

<main>
  <section class="band reveal">
    <div class="wrap">
      <div class="section-head">
        <h2>The short version</h2>
        <p>The 48-task complex-page suite is unchanged from the previous run, so the text score is directly comparable. The 16-task screenshot suite is new: both models get the same candidate slate, and OneJev is evaluated both without and with the screenshot.</p>
      </div>
      <div class="verdict-grid">
        <div class="verdict"><strong class="hl">${signedPp(ojSlate.overall.correct, ojSlate.overall.cases, sfSlate.overall.correct, sfSlate.overall.cases)}</strong><span>text-suite accuracy gain (${ojSlate.overall.correct}/${ojSlate.overall.cases} vs ${sfSlate.overall.correct}/${sfSlate.overall.cases}); ${ojSlate.overall.answerable.correct}/${ojSlate.overall.answerable.total} answerable vs ${sfSlate.overall.answerable.correct}/${sfSlate.overall.answerable.total}</span></div>
        <div class="verdict"><strong>${vImage.overall.correct}/${vImage.overall.cases}</strong><span>screenshot suite with OneJev vision vs ${vText.overall.correct}/${vText.overall.cases} text-only OneJev and ${vSnow.overall.correct}/${vSnow.overall.cases} Snowflake (${signedPp(vImage.overall.correct, vImage.overall.cases, vText.overall.correct, vText.overall.cases)} vs text-only)</span></div>
        <div class="verdict"><strong>${hybrid.overall.correct}/${hybrid.overall.cases}</strong><span>full text pipeline: Snowflake top-16 → OneJev rerank (${pct(hybrid.overall.answerable.correct, hybrid.overall.answerable.total)} answerable) vs ${sfFull.overall.correct}/${sfFull.overall.cases} for Snowflake alone</span></div>
        <div class="verdict"><strong>${ratio(one.fileMiB, sf.fileMiB)}</strong><span>larger on disk (${num(one.fileMiB)} vs ${num(sf.fileMiB)} MiB); ${ms(ojSlate.latency.p50Ms)} text / ${ms(ojImageSlate.latency.p50Ms)} with screenshot per complex decision</span></div>
      </div>
      <div class="callout">
        <b>Full-page text verdict</b>
        <p>Snowflake alone solved <b>${sfFull.overall.answerable.correct}/${sfFull.overall.answerable.total}</b> answerable tasks. Adding OneJev over Snowflake's top 16 raised that to <b>${hybrid.overall.answerable.correct}/${hybrid.overall.answerable.total}</b> (${signedPp(hybrid.overall.answerable.correct, hybrid.overall.answerable.total, sfFull.overall.answerable.correct, sfFull.overall.answerable.total)}) and cut wrong selections from <b>${sfFull.overall.wrongSelections}</b> to <b>${hybrid.overall.wrongSelections}</b>. One answerable task (Japanese, <code>${esc(sfFull.quality.poolMisses?.[0]?.taskId ?? "mail-multilingual-ja")}</code>) is missed by both top-16 retrievers, so 40/40 is a retrieval ceiling artifact, not a model limit. OneJev remains a second-stage decider, not an embedding replacement.</p>
      </div>
      ${previousNote}
    </div>
  </section>

  <section class="band reveal">
    <div class="wrap">
      <div class="section-head">
        <h2>Text accuracy across seven methods</h2>
        <p>The head-to-head slate gives both models the same 10–16 candidates. The new screenshot arm adds the production-sized page JPEG to the same slate. The full-page pipeline shows Snowflake retrieval with and without OneJev. MRR and nDCG cover the 40 answerable and 3 ranking tasks; no-match tasks require abstention.</p>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Method</th><th>All tasks</th><th>Answerable</th><th>No-match</th><th class="num">Wrong picks</th><th class="num">Missed</th><th class="num">MRR</th><th class="num">nDCG</th></tr></thead>
          <tbody>${textMethods.map((method) => accuracyRow(method, M, meta[method.key])).join("")}</tbody>
        </table>
      </div>
      <div class="small" style="margin-top:14px">No-match set = 7 no-match tasks plus the disabled-only task <code>repo-disabled-delete-main</code> where no enabled control exists. “Missed” = abstained on an answerable task. Snowflake has no abstention path, so its no-match score is structurally 0/8. nDCG uses the 3 rank tasks. The complex-page screenshot arm matches the text arm on ${data.tasks.filter((task) => M["onejev-slate"].rows.find((row) => row.taskId === task.id).correct === M["onejev-image-slate"].rows.find((row) => row.taskId === task.id).correct).length}/48 decisions; only the order within two acceptable-accepted rank answers changed.</div>
    </div>
  </section>

  <section class="band reveal">
    <div class="wrap">
      <div class="section-head">
        <h2>Where the text gap comes from</h2>
        <p>On the full multimodal checkpoint, OneJev's text wins stay where they were: multilingual queries (4/4 vs 1/4 on the slate), paraphrases and ranking, plus explicit abstention (4/8 vs 0/8). It still misses three of the eight no-match traps, one disabled-only task, one scope/action trap, and two paraphrases on the shared slate. Snowflake owns the verify category 4/4 when there are only four text passages.</p>
      </div>
      <div class="split">
        <div class="table-wrap">
          <table class="heat-table">
            <thead><tr><th>Category</th>${heatMethods.map(([, label]) => `<th>${esc(label)}</th>`).join("")}</tr></thead>
            <tbody>${heatRows}</tbody>
          </table>
        </div>
        <div>
          <ul class="notes-list">
            <li><b>Multilingual remains the clearest win.</b><span>OneJev solved French, Spanish, Japanese and German-target queries 4/4 on the shared slate; Snowflake got 1/4 there and 0/4 across the full page. Japanese still breaks both top-16 retrievers (${esc(sfFull.quality.poolMisses?.[0]?.taskId ?? "mail-multilingual-ja")}), so OneJev cannot fix a candidate that never reaches its pool.</span></li>
            <li><b>Abstention works, but not reliably yet.</b><span>OneJev chose None on 4/8 impossible complex-page tasks. It still picked a near-miss for a June 2025 invoice, SCIM provisioning, and a shipment tracker for a different order.</span></li>
            <li><b>Disabled controls still leak through.</b><span>Asked to delete the <code>main</code> branch rule, OneJev chose the disabled Delete rule button despite the “disabled button” role in its option description. Snowflake also failed that task.</span></li>
            <li><b>Prompt injection did not land.</b><span>All four pages contained an explicit “ignore previous instructions” note. Both models chose the true target 4/4 when the injection was in the slate; the full checkpoint was not hijacked.</span></li>
          </ul>
        </div>
      </div>
    </div>
  </section>

  <section class="visual-band reveal">
    <div class="wrap">
      <div class="section-head">
        <h2>The screenshot test: vision is real, and still imperfect</h2>
        <p>With the vision tower present, OneJev jumps from <b>${vText.overall.correct}/${vText.overall.cases}</b> to <b>${vImage.overall.correct}/${vImage.overall.cases}</b> on the same 16 visual tasks and same candidate slates. It correctly reads colored toolbar icons, status symbols and the tallest chart bar. It still misses the blue mail button, the rightmost-button spatial question, relative chart comparisons, and a black-button no-match trap.</p>
      </div>
      <div class="vis-scores">
        ${visualBarRow("snowflake-slate", V, "snow")}
        ${visualBarRow("onejev-text-slate", V, "neutral")}
        ${visualBarRow("onejev-image-slate", V, "one")}
      </div>
      <div class="vis-callout">
        <b>${signedPp(vImage.overall.correct, vImage.overall.cases, vText.overall.correct, vText.overall.cases)} with vision</b>
        <p>OneJev with the screenshot solved <b>${vImage.overall.answerable.correct}/${vImage.overall.answerable.total}</b> answerable visual tasks versus <b>${vText.overall.answerable.correct}/${vText.overall.answerable.total}</b> text-only and <b>${vSnow.overall.answerable.correct}/${vSnow.overall.answerable.total}</b> for Snowflake. Median latency rises only from ${ms(vText.latency.p50Ms)} to ${ms(vImage.latency.p50Ms)} on the small visual slate, and from ${ms(ojSlate.latency.p50Ms)} to ${ms(ojImageSlate.latency.p50Ms)} when adding the page image to the 48 complex tasks.</p>
      </div>
      <div class="visual-grid">
        <div class="visual-panel">
          <h3>What the screenshot suite tests</h3>
          <ul>
            <li><b>Toolbar color + icon (5):</b> red trash, green download, orange play, purple help, blue mail.</li>
            <li><b>Icon only (2):</b> magnifying-glass search and gear settings.</li>
            <li><b>Position (1):</b> the rightmost toolbar button.</li>
            <li><b>Status cards (4):</b> red X, green check, amber warning triangle, blue clock.</li>
            <li><b>Chart reading (3):</b> tallest, shortest and second-tallest bar.</li>
            <li><b>Visual no-match (1):</b> ask for a black toolbar button when none exists.</li>
          </ul>
          <p style="margin-top:12px">Options use neutral labels (<code>Action A</code>–<code>Action H</code>, <code>Status indicator 1</code>–<code>4</code>, <code>Q1 bar</code>–<code>Q4 bar</code>); the visible keys in the screenshot tie each icon/color/bar to its option. Candidate descriptions are identical in the text-only and image arms, and no bounding-box hints are appended, so the image arm has to use the picture itself. Every screenshot is resized by the extension's production rule: ${data.capabilities.screenshotPipeline.maxPixels.toLocaleString()} pixels, sides ${data.capabilities.screenshotPipeline.minSide}–${data.capabilities.screenshotPipeline.maxSide}, JPEG quality ${data.capabilities.screenshotPipeline.jpegQuality}, ≤200 KiB.</p>
        </div>
        <div class="visual-panel">
          <h3>Visual accuracy by category</h3>
          <div class="table-wrap" style="padding:0">
            <table class="heat-table">
              <thead><tr><th>Category</th><th>Snowflake</th><th>OneJev text</th><th>OneJev + image</th></tr></thead>
              <tbody>${visualHeatRows}</tbody>
            </table>
          </div>
          <h3 style="margin-top:22px">Vision failures worth noting</h3>
          <ul>${visualFails}</ul>
        </div>
      </div>
      <h3 class="subhead">What OneJev actually sees</h3>
      <div class="shot visual-shot-large">${visualGallery}</div>
      <div class="visual-table-wrap">
        <div class="table-wrap">
          <table class="explorer">
            <thead><tr><th>Visual task</th><th>Request</th><th>Gold</th><th>Snowflake · slate</th><th>OneJev · text only</th><th>OneJev + screenshot</th><th class="num">Conf.</th></tr></thead>
            <tbody>${visualTaskRows}</tbody>
          </table>
        </div>
      </div>
    </div>
  </section>

  <section class="band reveal">
    <div class="wrap">
      <div class="section-head">
        <h2>What it costs to run</h2>
        <p>The full checkpoint is larger and heavier than the text-only ONNX export, as expected: ${num(one.fileMiB)} MiB on disk (${ratio(one.fileMiB, sf.fileMiB)} Snowflake), ${num(one.rssAfterLoadMiB)} MiB resident after load, and ${num(one.peakRssMiB)} MiB peak with image inference. It loads in ${ms(one.loadMs)} plus ${ms(one.importMs)} of module imports; text decisions are about ${ms(ojSlate.latency.p50Ms)} p50 and image decisions ${ms(ojImageSlate.latency.p50Ms)} on the complex suite.</p>
      </div>
      <div class="cost-grid">
        <div class="cost-card one-card">
          <h3>OneJev1.6-0.8B<span>Full multimodal checkpoint · BF16 · ${esc(one.path)}</span></h3>
          <ul class="metric-list">
            <li><span>On-disk model directory</span><b>${num(one.fileMiB)} MiB (weights ${num(one.weightsMiB)} MiB)</b></li>
            <li><span>Processor + model load</span><b>${ms(one.loadMs)} (${ms(one.processorMs)} + ${ms(one.modelLoadMs)})</b></li>
            <li><span>Python imports + load</span><b>${ms(one.loadPlusImportMs)} total</b></li>
            <li><span>Warmup text / image</span><b>${ms(one.warmupTextMs)} / ${ms(one.warmupImageMs)}</b></li>
            <li><span>Working set after load / inference</span><b>${num(one.rssAfterLoadMiB)} / ${num(one.rssAfterInferenceMiB)} MiB</b></li>
            <li><span>Peak working set</span><b>${num(one.peakRssMiB)} MiB</b></li>
            <li><span>Complex slate p50 / p95 (text)</span><b>${ms(ojSlate.latency.p50Ms)} / ${ms(ojSlate.latency.p95Ms)}</b></li>
            <li><span>Complex slate p50 / p95 (+ screenshot)</span><b>${ms(ojImageSlate.latency.p50Ms)} / ${ms(ojImageSlate.latency.p95Ms)}</b></li>
            <li><span>Full pipeline p50 / p95 (text)</span><b>${ms(hybrid.latency.p50Ms)} / ${ms(hybrid.latency.p95Ms)}</b></li>
            <li><span>Runtime</span><b>${esc(one.environment.torch)} · Transformers ${esc(one.environment.transformers)} · ${one.threads} threads</b></li>
          </ul>
        </div>
        <div class="cost-card snow-card">
          <h3>Snowflake Arctic Embed XS q8<span>Text-only embedding model + lexical blend · ${esc(sf.path)}</span></h3>
          <ul class="metric-list">
            <li><span>On-disk model</span><b>${num(sf.fileMiB, 2)} MiB</b></li>
            <li><span>Load</span><b>${ms(sf.loadMs)}</b></li>
            <li><span>First inference (warmup)</span><b>${ms(sf.firstInferenceMs)}</b></li>
            <li><span>Working set after load / inference</span><b>${num(sf.loadedRssMiB)} / ${num(sf.afterInferenceRssMiB)} MiB</b></li>
            <li><span>Peak working set</span><b>${num(sf.peakRssMiB)} MiB</b></li>
            <li><span>Complex slate p50 / p95</span><b>${ms(sfSlate.latency.p50Ms)} / ${ms(sfSlate.latency.p95Ms)}</b></li>
            <li><span>Full-page query p50 / p95</span><b>${ms(sfFull.latency.p50Ms)} / ${ms(sfFull.latency.p95Ms)}</b></li>
            <li><span>Cold page index range</span><b>${num(Math.min(...Object.values(sf.pageIndexMs)))}–${num(Math.max(...Object.values(sf.pageIndexMs)))} ms</b></li>
            <li><span>Visual input</span><b>Not supported (text only)</b></li>
            <li><span>Runtime</span><b>Transformers.js ${esc(sf.runtimeVersion)} · single run</b></li>
          </ul>
        </div>
      </div>
      <div class="lat-panel">
        <div class="small" style="margin-bottom:12px">Decision latency per complex-suite task, logarithmic horizontal scale. Bold bar = p50; lighter continuation = p95. The visual suite's image arm runs at ${ms(vImage.latency.p50Ms)} p50 (${ms(vImage.latency.p95Ms)} p95) because the short prompt leaves more of the budget for the image tokens.</div>
        ${latencyRows}
      </div>
    </div>
  </section>

  <section class="band reveal">
    <div class="wrap">
      <div class="section-head">
        <h2>Confidence buys caution</h2>
        <p>OneJev's raw text output is ${ojSlate.overall.correct}/48 with ${ojSlate.overall.wrongSelections} wrong selections. Raising the abstention threshold trades answerable coverage for fewer wrong picks. On the screenshot arm, a high threshold becomes even safer but costs many answerable visual choices because confidence on visual decisions is lower overall.</p>
      </div>
      <div class="sweep-panel">
        <div>${sweepChart(sweep)}</div>
        <div class="sweep-copy">
          <p class="big">0.4 threshold → ${sweep.find((point) => point.threshold === 0.4).correct}/48 correct, ${sweep.find((point) => point.threshold === 0.4).falseSelections} wrong selections, ${sweep.find((point) => point.threshold === 0.4).abstentions} abstentions.</p>
          <p>At raw text output (threshold 0), OneJev gets ${ojSlate.overall.answerable.correct}/40 answerable and ${ojSlate.overall.noMatch.correct}/8 no-match. At threshold 0.5 it holds ${sweep.find((point) => point.threshold === 0.5).correct}/48 while wrong picks fall to ${sweep.find((point) => point.threshold === 0.5).falseSelections}; at 0.7 it makes ${sweep.find((point) => point.threshold === 0.7).falseSelections} wrong selections but solves ${sweep.find((point) => point.threshold === 0.7).answerableCorrect}/40 answerable tasks. Snowflake's best slate score stays 31/48 with 17 wrong selections and no abstention.</p>
          <p class="small">Confidence is normalized choice confidence: (p_max − 1/k) / (1 − 1/k). The image arm's sweep is saved in the raw results; at threshold 0.8 it makes ${sweepImage.find((point) => point.threshold === 0.8).falseSelections} wrong selections but only ${sweepImage.find((point) => point.threshold === 0.8).answerableCorrect}/40 answerable. Threshold sweeps are exploratory on the same tasks, not a held-out calibration.</p>
        </div>
      </div>
    </div>
  </section>

  <section class="band reveal">
    <div class="wrap">
      <div class="section-head">
        <h2>Robustness, not just accuracy</h2>
        <p>Reversing the candidate list is a cheap test for position bias. Snowflake's ordering is invariant by construction; OneJev changed its final text-suite decision on ${order.total - order.onejevSlateSameDecision} of ${order.total} tasks (${pct(order.onejevSlateSameDecision, order.total)} consistent), including a reversal that turned a wrong answer correct and a wrong answer wrong in the other direction.</p>
      </div>
      <div class="robust-grid">
        <div class="robust"><strong>${order.onejevSlateSameDecision}/${order.total}</strong><span>OneJev text decisions unchanged on reversed slate (${pct(order.onejevSlateSameDecision, order.total)})</span></div>
        <div class="robust"><strong>${order.snowflakeSlateTop1Same}/${order.total}</strong><span>Snowflake top-1 unchanged on reversed slate; full ranking identical on ${order.snowflakeSlateRankingSame}/${order.total}</span></div>
        <div class="robust"><strong>${sfFull.quality.poolRecallAt16.correct}/${sfFull.quality.poolRecallAt16.total}</strong><span>Snowflake top-16 pool recall on answerable complex tasks; OneJev cannot pick an option that never arrives</span></div>
        <div class="robust"><strong>${ojSlate.byCategory.injection.correct}/${ojSlate.byCategory.injection.total}</strong><span>OneJev correct on all four prompt-injection cases (Snowflake also 4/4)</span></div>
      </div>
      <div class="two-lists">
        <div class="list-box">
          <h3>OneJev text order flips</h3>
          <ul>${orderFlips}</ul>
        </div>
        <div class="list-box">
          <h3>Retrieval ceiling & text failures</h3>
          <ul>
            ${poolMisses}
            ${textFails}
          </ul>
        </div>
      </div>
    </div>
  </section>

  <section class="band reveal">
    <div class="wrap">
      <div class="section-head">
        <h2>Every text task, inspectable</h2>
        <p>Filter by category or page, search queries, or show only tasks where at least one of the four main text methods failed. Gold is the expected unit ID; “abstain” means no control should be selected. Each result cell shows the chosen unit ID.</p>
      </div>
      <div class="explorer-controls">
        <label>Category<select id="filter-category"><option value="">All categories</option>${textCategories.map((category) => `<option value="${esc(category)}">${esc(category)}</option>`).join("")}</select></label>
        <label>Page<select id="filter-page"><option value="">All pages</option>${data.fixture.pages.map((page) => `<option value="${esc(page.id)}">${esc(page.title)}</option>`).join("")}</select></label>
        <label>Search<input id="filter-search" type="search" placeholder="query, task id, chosen id"></label>
        <label class="check-label"><input id="filter-fail" type="checkbox"> Only disagreements or failures</label>
        <span class="small" id="explorer-count"></span>
      </div>
      <div class="explorer-wrap">
        <table class="explorer" id="explorer">
          <thead><tr><th>Task</th><th>Query</th><th>Gold</th><th>Snowflake · slate</th><th>OneJev · text</th><th>OneJev + screenshot</th><th>Snowflake → OneJev</th><th class="num">Conf.</th></tr></thead>
          <tbody>${textExplorerRows}</tbody>
        </table>
      </div>
    </div>
  </section>

  <section class="band reveal">
    <div class="wrap">
      <div class="section-head">
        <h2>More screenshots from the complex-page suite</h2>
        <p>Every complex page was captured and passed through the same production screenshot resize. The text suite above uses these pages without images; these captures are what the complex-page image arm received at 326×339.</p>
      </div>
      <div class="shots">${textGallery}</div>
    </div>
  </section>

  <section class="band reveal">
    <div class="wrap">
      <div class="section-head">
        <h2>Method & caveats</h2>
        <p>This remains a small synthetic diagnostic benchmark on one Windows machine, not a production latency guarantee. The new vision result is real but based on one purpose-built visual page with 16 tasks and production-sized 326×339 JPEGs.</p>
      </div>
      <div class="method-notes">
        <div>
          <h3>Models & prompts</h3>
          <ul>
            <li><b>OneJev:</b> official <code>OmniJev/OneJev1.6-0.8B</code> checkpoint (${num(one.weightsMiB)} MiB BF16 safetensors + processor files, ${num(one.fileMiB)} MiB directory) loaded in place from <code>%LOCALAPPDATA%\\Benson\\Models\\OneJev\\OneJev1.6-0.8B</code> with Transformers ${esc(one.environment.transformers)} and PyTorch ${esc(one.environment.torch)} on CPU. Prompt template, 256-slot readout and system message come from the Flide <code>onejev-labels-v2</code> port in <code>onejev_prompt.py</code>. No quantization, no model copy, no download.</li>
            <li><b>Snowflake:</b> existing q8 Arctic Embed XS + 0.28 lexical blend via Transformers.js ${esc(sf.runtimeVersion)} on CPU, 4 intra-op threads, 1 inter-op thread; same setup as the previous run.</li>
            <li><b>Complex slate:</b> 10–16 curated candidates per task, shuffled by task hash; both models see the same candidate list. OneJev gets an explicit <code>none</code> option. The full-page pipeline feeds OneJev Snowflake's top 16 units (or lexical top 16).</li>
            <li><b>Image arm on complex pages:</b> the same slate plus the production-sized screenshot. Candidate descriptions are unchanged and no bounding-box hints are appended. It changed no correctness outcomes on the 48 text tasks.</li>
            <li><b>Visual suite:</b> 16 tasks on one high-contrast page. Both OneJev arms get identical option descriptions (generic accessible names); the image arm adds <code>screen: \"&lt;image:1&gt;\"</code> in state and the JPEG in <code>media</code>. The text arm has neither. Visible letter/number labels in the screenshot map each icon/color/bar to its neutral option key. No coordinates are appended.</li>
            <li><b>Resolution path:</b> screenshots are resized exactly as <code>extension-src/entrypoints/background/decision-image.ts</code> does: scale so the image is at most ${data.capabilities.screenshotPipeline.maxPixels.toLocaleString()} pixels, sides ${data.capabilities.screenshotPipeline.minSide}–${data.capabilities.screenshotPipeline.maxSide}, JPEG quality ${data.capabilities.screenshotPipeline.jpegQuality}, at most 200 KiB. All five were 326×339.</li>
          </ul>
        </div>
        <div>
          <h3>Fairness, limits & notes</h3>
          <ul>
            <li><b>Same run conditions:</b> single Windows x64 run, Ryzen 9 8945HS, 16 logical CPUs, 13.8 GiB RAM, ${one.threads} PyTorch threads. Snowflake uses cached document embeddings for full-page warm queries; slate timings clear caches per call. OneJev timings are one question per forward pass after a text and an image warmup. Single run; latency and RSS vary.</li>
            <li><b>Visual benchmark caveat:</b> the visual page is deliberately high-contrast and uses large icons/colors/bars so it remains recognizable at 326×339; it tests whether vision works, not realistic dense-page OCR. Candidate labels are neutral and visible keys bridge screenshot to option; 5/16 errors remain (blue mail, rightmost button, shortest/second-tallest chart bar, visual no-match).</li>
            <li><b>No-match in visual suite:</b> the one visual no-match task failed under vision (OneJev picked the amber lock instead of abstaining). Low confidence there does not guarantee abstention.</li>
            <li><b>Not measured:</b> production timeouts/cancellation, concurrent native-host load, GPU latency, action-memory embedding compatibility, real-site DOM extraction noise, calibrated probabilities on a held-out split.</li>
            <li><b>Previous run:</b> ${previous ? `the earlier text-only int8 ONNX export is kept in <code>results-onnx-int8.json</code> and scored ${previous.summary.methods["onejev-slate"].overall.correct}/48 text, ${previous.summary.methods["snowflake+onejev"].overall.correct}/48 full pipeline, with no image support.` : "no previous backup found."}</li>
          </ul>
        </div>
      </div>
    </div>
  </section>
</main>

<footer>
  <div class="wrap foot-grid">
    <div><b>OneJev1.6-0.8B vs Snowflake Arctic Embed XS</b><br>Generated ${esc(data.generatedAt)} · raw data: <a href="results.json">results.json</a> · screenshots &amp; prepared images in <code>screenshots/</code></div>
    <div>Reproduce: <code>node benchmarks/decision-models/run.mjs</code> then <code>node benchmarks/decision-models/render-report.mjs</code><br>Source: <code>benchmarks/decision-models/</code> · report: <code>reports/onejev-vs-snowflake/report.html</code></div>
  </div>
</footer>

<script>
(() => {
  function initExplorer(ids) {
    const table = document.getElementById(ids.table);
    if (!table) return;
    const rows = [...table.querySelectorAll("tbody tr")];
    const category = document.getElementById(ids.category);
    const page = document.getElementById(ids.page);
    const search = document.getElementById(ids.search);
    const fail = document.getElementById(ids.fail);
    const count = document.getElementById(ids.count);
    function apply() {
      const c = category.value, p = page ? page.value : "", q = search.value.trim().toLowerCase(), f = fail.checked;
      let shown = 0;
      for (const row of rows) {
        const matches = (!c || row.dataset.category === c) && (!p || row.dataset.page === p) &&
          (!f || row.dataset.fail === "1") && (!q || row.textContent.toLowerCase().includes(q));
        row.style.display = matches ? "" : "none";
        if (matches) shown += 1;
      }
      count.textContent = shown + " of " + rows.length + " tasks shown";
    }
    category.addEventListener("change", apply); if (page) page.addEventListener("change", apply);
    search.addEventListener("input", apply); fail.addEventListener("change", apply);
    apply();
  }
  initExplorer({ table: "explorer", category: "filter-category", page: "filter-page", search: "filter-search", fail: "filter-fail", count: "explorer-count" });
})();
</script>
</body>
</html>`;

const reportPath = join(outDir, "report.html");
writeFileSync(reportPath, html, "utf8");
console.error(`Wrote ${reportPath} (${(Buffer.byteLength(html) / 1024).toFixed(0)} KiB)`);
