// Draws the size test as a self-contained page: cost, time and tokens against the number of decisions.
//
//   node benchmarks/chart.mjs      reads results/hard.jsonl, writes results/size.html
import { writeFileSync } from "node:fs";
import path from "node:path";
import { HERE, readJsonl } from "./lib.mjs";

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const METRICS = {
  cost: (r) => r.costUsd,
  time: (r) => r.durationMs / 1000,
  tokens: (r) => r.tokens.input + r.tokens.cacheWrite + r.tokens.cacheRead + r.tokens.output,
};

/** One suite's runs, as totals per size and per kind of question. Only totals go into the page. */
function suite(name) {
  const input = path.join(HERE, "results", `${name}.jsonl`);
  const runs = [...new Map(readJsonl(input).filter((r) => r.ok).map((r) => [r.id, r])).values()].filter((r) => !r.leaks);
  const scores = new Map(readJsonl(input.replace(/\.jsonl$/, ".judged.jsonl")).map((r) => [r.id, r.score]));
  const totals = (cell) => {
    const stat = (fn) => Object.fromEntries(Object.entries(METRICS).map(([key, value]) => [key, fn(cell.map(value))]));
    return { runs: cell.length, correct: cell.filter((r) => scores.get(r.id) === 1).length, mean: stat(mean), median: stat(median) };
  };
  const pair = (matches) => ({ port: totals(runs.filter((r) => matches(r) && r.arm === "B")), file: totals(runs.filter((r) => matches(r) && r.arm === "C")) });
  // A size is drawn only when every run of it is in and scored, so a run in progress never shows as a point.
  const expected = Math.max(...runs.map((r) => runs.filter((o) => o.size === r.size && o.arm === r.arm).length));
  const complete = (size) =>
    ["B", "C"].every((arm) => runs.filter((r) => r.size === size && r.arm === arm && scores.has(r.id)).length === expected);
  const points = [...new Set(runs.map((r) => r.size))]
    .filter(complete)
    .sort((a, b) => a - b)
    .map((size) => ({ size, ...pair((r) => r.size === size) }));
  const kinds = [...new Set(runs.map((r) => r.category))].map((kind) => ({ kind, ...pair((r) => r.category === kind) }));
  return { points, kinds, models: runs.map((r) => r.model).filter(Boolean) };
}

const hard = suite("hard");
const data = {
  points: hard.points,
  kinds: hard.kinds,
  model: [...new Set(hard.models)].join(", ") || "claude-sonnet-5-6",
};

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>mem-port vs a DECISIONS.md file</title>
<meta name="claude:search" content="Benchmark charts comparing mem-port with a markdown decisions file. Line charts show cost, time and tokens per question as the number of recorded decisions grows.">
<style>
:root { color-scheme: light; --surface: #ffffff; --ink: #191919; --muted: #666666; --grid: #e6e6e6; --port: #257de0; --file: #f47230; }
@media (prefers-color-scheme: dark) {
  :root:where(:not([data-theme="light"])) { color-scheme: dark; --surface: #191919; --ink: #efefef; --muted: #9c9c9c; --grid: #333333; --port: #338ced; --file: #e76624; }
}
:root[data-theme="dark"] { color-scheme: dark; --surface: #191919; --ink: #efefef; --muted: #9c9c9c; --grid: #333333; --port: #338ced; --file: #e76624; }
body { margin: 0; background: var(--surface); color: var(--ink); font: 15px/1.5 system-ui, sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 28px 18px 48px; }
h1 { font-size: 24px; margin: 0 0 8px; }
h2 { font-size: 16px; margin: 32px 0 2px; }
h2.part { font-size: 20px; margin-top: 48px; }
p { margin: 0 0 10px; }
.muted { color: var(--muted); }
.bar { display: flex; gap: 18px; align-items: center; flex-wrap: wrap; margin-top: 18px; }
section { padding: 4px 0 8px; }
.legend { display: flex; gap: 18px; font-size: 13px; margin: 4px 0 10px; }
.caption { color: var(--muted); font-size: 12px; margin: 6px 0 0; }
.key::before { content: ""; display: inline-block; width: 14px; height: 3px; margin-right: 6px; vertical-align: middle; background: var(--c); }
button { font: inherit; color: var(--ink); background: none; border: 1px solid var(--grid); padding: 3px 12px; cursor: pointer; }
button[aria-pressed="true"] { border-color: var(--ink); }
.chart { position: relative; }
svg { display: block; width: 100%; overflow: visible; }
svg text { fill: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
svg .label { fill: var(--ink); }
.tip { position: absolute; top: 0; pointer-events: none; background: var(--surface); border: 1px solid var(--grid); padding: 6px 10px; font-size: 13px; white-space: nowrap; display: none; z-index: 1; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 13px; font-variant-numeric: tabular-nums; margin-top: 8px; }
th, td { text-align: right; padding: 5px 8px; border-bottom: 1px solid var(--grid); white-space: nowrap; }
tr > :first-child:is(td), th[rowspan] { text-align: left; }
</style>
</head>
<body>
<main>
<h1>mem-port vs a DECISIONS.md file</h1>
<p class="muted" id="method"></p>
<p id="claim"></p>
<h2>What is an ADR?</h2>
<p class="muted">An ADR (Architecture Decision Record) is a short note about one technical choice: the problem that forced it, what was decided, and which options were rejected. It keeps the reason, which the code alone does not show. Each decision in this test is one ADR, stored as a record in mem-port or as a section in the markdown file.</p>
<div class="bar">
  <span>
    <button data-stat="mean" aria-pressed="true">Mean</button>
    <button data-stat="median" aria-pressed="false">Median</button>
  </span>
</div>
<h2 class="part">20 harder questions</h2>
<p class="muted">Reworded, replaced by a newer decision, one of several look-alikes, needing two or three decisions, or never recorded at all.</p>
<div id="charts"></div>
<h2>The numbers</h2>
<div class="scroll"><table id="table"></table></div>
<h2>By kind of question, all sizes</h2>
<div class="scroll"><table id="kinds"></table></div>
<h2>Read with care</h2>
<p class="muted">Each question was run once per side and size, so single runs move these numbers. The decisions are invented for the test, and the filler around those asked about was generated by a model. mem-port was improved after earlier runs of this benchmark showed what it missed. A mean counts the runs where the whole file was read; a median mostly hides them.</p>
<p class="muted">Searching the file is cheap and reading it whole is not. Claude Code will not read more than 256 KB of it in one go (1000 decisions here are 290 KB), and the harder questions were not run at that size. The filler also never touches the topics asked about, which makes the file easier to search than a real decision log.</p>
<p class="muted">In an earlier test with 6 simpler questions, the file was about 40% cheaper than mem-port at 10 decisions ($0.040 vs $0.065). At 1000 decisions, where the file is too large to read in one go, it was also slightly cheaper ($0.060 vs $0.067).</p>
</main>
<script>
const DATA = ${JSON.stringify(data)};
const METRICS = [
  { key: "cost", title: "Cost per question", format: (v) => "$" + v.toFixed(3), more: "more expensive", less: "cheaper" },
  { key: "time", title: "Time per question", format: (v) => v.toFixed(1) + "s", more: "slower", less: "faster" },
  { key: "tokens", title: "Tokens per question", format: (v) => Math.round(v / 1000) + "k", more: "more tokens", less: "fewer tokens" },
];
const KINDS = { paraphrased: "Reworded", superseded: "Replaced", lookalike: "Look-alike", combined: "Combined", unrecorded: "Never recorded" };
let stat = "mean";

const difference = (m, p) => {
  const ratio = p.port[stat][m.key] / p.file[stat][m.key] - 1;
  return "mem-port " + Math.abs(ratio * 100).toFixed(0) + "% " + (ratio > 0 ? m.more : m.less);
};

// A smooth line through every point that never goes above or below its neighbours (monotone cubic),
// so the curve does not suggest values that were not measured.
function curve(at) {
  const h = at.slice(1).map((p, i) => p[0] - at[i][0]);
  const slope = at.slice(1).map((p, i) => (p[1] - at[i][1]) / h[i]);
  const tangent = at.map((_, i) => {
    const before = slope[i - 1], after = slope[i];
    if (before === undefined) return after;
    if (after === undefined) return before;
    if (before * after <= 0) return 0;
    const near = 2 * h[i] + h[i - 1], far = h[i] + 2 * h[i - 1];
    return (near + far) / (near / before + far / after);
  });
  return "M" + at[0] + h.map((w, i) =>
    "C" + [at[i][0] + w / 3, at[i][1] + (tangent[i] * w) / 3] + " " +
      [at[i + 1][0] - w / 3, at[i + 1][1] - (tangent[i + 1] * w) / 3] + " " + at[i + 1]).join("");
}

function draw(m, box, points) {
  const last = points[points.length - 1];
  const width = box.clientWidth, height = 360, left = 46, right = width < 520 ? 52 : 118, top = 12, bottom = 34;
  const values = points.flatMap((p) => [p.port[stat][m.key], p.file[stat][m.key]]);
  const raw = Math.max(...values) / 4, power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= raw);
  const max = step * Math.ceil(Math.max(...values) / step);
  const x = (size) => left + (size / last.size) * (width - left - right);
  const y = (v) => top + (1 - v / max) * (height - top - bottom);
  const tick = (v) => (m.key === "cost" ? "$" + v.toFixed(2) : m.key === "time" ? +v.toFixed(1) + "s" : Math.round(v / 1000) + "k");

  let out = "";
  for (let v = 0; v <= max + step / 2; v += step) {
    out += '<line x1="' + left + '" x2="' + (width - right) + '" y1="' + y(v) + '" y2="' + y(v) + '" stroke="var(--grid)"/>';
    out += '<text x="' + (left - 8) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + tick(v) + "</text>";
  }
  points.forEach((p, i) => {
    const close = (j) => points[j] && Math.abs(x(points[j].size) - x(p.size)) < 30;
    const anchor = close(i + 1) ? "end" : close(i - 1) ? "start" : "middle";
    out += '<text x="' + x(p.size) + '" y="' + (height - 16) + '" text-anchor="' + anchor + '">' + p.size + "</text>";
  });
  out += '<text x="' + (left + width - right) / 2 + '" y="' + (height - 1) + '" text-anchor="middle">decisions recorded</text>';
  out += '<line class="cross" y1="' + top + '" y2="' + (height - bottom) + '" stroke="var(--muted)" stroke-dasharray="3 3" visibility="hidden"/>';

  const ends = ["port", "file"].map((arm) => ({ arm, at: y(last[arm][stat][m.key]) })).sort((a, b) => a.at - b.at);
  if (ends[1].at - ends[0].at < 16) {
    const middle = (ends[0].at + ends[1].at) / 2;
    ends[0].at = middle - 8;
    ends[1].at = middle + 8;
  }
  for (const { arm, at } of ends) {
    const color = "var(--" + arm + ")";
    out += '<path fill="none" stroke="' + color + '" stroke-width="2" d="' +
      curve(points.map((p) => [x(p.size), y(p[arm][stat][m.key])])) + '"/>';
    for (const p of points) {
      out += '<circle cx="' + x(p.size) + '" cy="' + y(p[arm][stat][m.key]) + '" r="4" fill="' + color + '" stroke="var(--surface)" stroke-width="2"/>';
    }
    const name = width < 520 ? "" : (arm === "port" ? "mem-port " : "file ");
    out += '<text class="label" x="' + (x(last.size) + 10) + '" y="' + (at + 4) + '">' + name + m.format(last[arm][stat][m.key]) + "</text>";
  }
  box.innerHTML = '<svg height="' + height + '" role="img" aria-label="' + m.title + ' by number of decisions">' + out + '</svg><div class="tip"></div>';

  const svg = box.querySelector("svg"), tip = box.querySelector(".tip"), cross = box.querySelector(".cross");
  svg.addEventListener("pointermove", (event) => {
    const at = event.clientX - svg.getBoundingClientRect().left;
    const p = points.reduce((best, q) => (Math.abs(x(q.size) - at) < Math.abs(x(best.size) - at) ? q : best));
    cross.setAttribute("x1", x(p.size));
    cross.setAttribute("x2", x(p.size));
    cross.setAttribute("visibility", "visible");
    tip.style.display = "block";
    tip.innerHTML = "<b>" + p.size + " decisions</b><br>mem-port " + m.format(p.port[stat][m.key]) +
      "<br>Markdown file " + m.format(p.file[stat][m.key]) + "<br>" + difference(m, p);
    tip.style.left = Math.min(Math.max(x(p.size) + 10, 0), width - tip.offsetWidth) + "px";
  });
  svg.addEventListener("pointerleave", () => {
    tip.style.display = "none";
    cross.setAttribute("visibility", "hidden");
  });
}

const cells = (tag, row) => "<tr>" + row.map((c) => "<" + tag + ">" + c + "</" + tag + ">").join("") + "</tr>";
// Two header rows: what is measured, then which side.
const grouped = (first, groups, rows) =>
  '<tr><th rowspan="2">' + first + "</th>" + groups.map((g) => '<th colspan="2" style="text-align: center">' + g + "</th>").join("") + "</tr>" +
  cells("th", groups.flatMap(() => ["mem-port", "file"])) + rows.map((row) => cells("td", row)).join("");
const score = (side) => side.correct + "/" + side.runs;

function render() {
  const points = DATA.points;
  // Title, legend and conditions sit with each chart, so a screenshot of one still says what it shows.
  const legend = '<p class="legend"><span class="key" style="--c: var(--port)">mem-port</span><span class="key" style="--c: var(--file)">Markdown file</span></p>';
  const caption = '<p class="caption">' + points[0].port.runs + " harder questions per size, " + DATA.model + ". Decisions invented for the test.</p>";
  document.getElementById("charts").innerHTML = METRICS.map((m) =>
    '<section><h2>' + m.title + " (" + stat + ")</h2>" + legend + '<div class="chart" id="' + m.key + '"></div>' + caption + "</section>").join("");
  for (const m of METRICS) draw(m, document.getElementById(m.key), points);

  const groups = METRICS.map((m) => m.key[0].toUpperCase() + m.key.slice(1)).concat("Fully correct");
  document.getElementById("table").innerHTML = grouped("Decisions", groups, points.map((p) => [p.size].concat(
    METRICS.flatMap((m) => [m.format(p.port[stat][m.key]), m.format(p.file[stat][m.key])]),
    [score(p.port), score(p.file)],
  )));
  const cost = METRICS[0];
  document.getElementById("kinds").innerHTML = grouped("Kind", ["Fully correct", "Cost"], DATA.kinds.map((k) =>
    [KINDS[k.kind] || k.kind, score(k.port), score(k.file), cost.format(k.port[stat].cost), cost.format(k.file[stat].cost)]));
}

const money = (v) => "$" + v.toFixed(3);
const from = DATA.points[0], to = DATA.points[DATA.points.length - 1];
const port = DATA.points.map((p) => p.port.mean.cost);
const perfect = DATA.points.every((p) => p.port.correct === p.port.runs && p.file.correct === p.file.runs);
document.getElementById("method").textContent =
  "Claude Code (" + DATA.model + ") answering why a team decided something, with the decisions held in mem-port or in one markdown file.";
document.getElementById("claim").innerHTML =
  "<b>mem-port's cost per question does not grow with the number of decisions.</b> Its mean stayed between " +
  money(Math.min(...port)) + " and " + money(Math.max(...port)) + " from " + from.size + " to " + to.size +
  " decisions, while the file's went from " + money(from.file.mean.cost) + " to " + money(to.file.mean.cost) + "." +
  (perfect ? " Both answered every question correctly." : "");
for (const button of document.querySelectorAll("button[data-stat]")) {
  button.addEventListener("click", () => {
    stat = button.dataset.stat;
    for (const other of document.querySelectorAll("button[data-stat]")) other.setAttribute("aria-pressed", other === button);
    render();
  });
}
addEventListener("resize", render);
render();
</script>
</body>
</html>
`;

const out = path.join(HERE, "results", "size.html");
writeFileSync(out, html);
console.log(`${out}: ${hard.points.length} sizes`);
