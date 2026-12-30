// Turns raw results into the published tables.
//
//   node benchmarks/report.mjs results/x.jsonl
import path from "node:path";
import { HERE, readJsonl } from "./lib.mjs";

const METRICS = [
  ["Tokens", (r) => r.tokens.input + r.tokens.cacheWrite + r.tokens.cacheRead + r.tokens.output, (v) => Math.round(v).toLocaleString("en-US")],
  ["Cost (USD)", (r) => r.costUsd, (v) => v.toFixed(3)],
  ["Time (s)", (r) => r.durationMs / 1000, (v) => v.toFixed(1)],
  ["Turns", (r) => r.turns, (v) => v.toFixed(1)],
  ["Tool calls", (r) => Object.values(r.toolCalls).reduce((a, b) => a + b, 0), (v) => v.toFixed(1)],
];
const CATEGORIES = ["covered", "adjacent", "control"];

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** 95% interval for the median, resampling questions. Seeded, so the report is the same every time. */
function interval(values) {
  let state = 1;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
  const medians = Array.from({ length: 10_000 }, () =>
    median(values.map(() => values[Math.floor(random() * values.length)])),
  ).sort((a, b) => a - b);
  return [medians[250], medians[9750]];
}

const percent = (ratio) => `${ratio >= 1 ? "+" : ""}${((ratio - 1) * 100).toFixed(0)}%`;
const table = (head, rows) =>
  [head, head.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");

const [file] = process.argv.slice(2);
if (!file) {
  console.error("Usage: node benchmarks/report.mjs results/<name>.jsonl");
  process.exit(1);
}
const input = path.resolve(HERE, file);
const all = readJsonl(input);
const latest = [...new Map(all.filter((r) => r.ok).map((r) => [r.id, r])).values()];
const runs = latest.filter((r) => !r.leaks);
const scores = new Map(readJsonl(input.replace(/\.jsonl$/, ".judged.jsonl")).map((r) => [r.id, r.score]));
const seed = readJsonl(path.join(HERE, "results", "seed.jsonl"));

const questions = [...new Set(runs.map((r) => r.question))]
  .map((id) => {
    const of = (arm) => runs.filter((r) => r.question === id && r.arm === arm);
    return { id, category: runs.find((r) => r.question === id).category, A: of("A"), B: of("B") };
  })
  .filter((q) => q.A.length && q.B.length)
  .sort((a, b) => CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) || a.id.localeCompare(b.id));

const med = (runsOfArm, value) => median(runsOfArm.map(value));
const ratios = (subset, value) => subset.map((q) => med(q.B, value) / med(q.A, value));

const out = [];
out.push(
  `${runs.length} runs over ${questions.length} questions. Excluded: ${all.length - all.filter((r) => r.ok).length} failed, ` +
    `${latest.length - runs.length} that reached outside the checkout.`,
);

out.push("\n### Headline: with mem-port compared with without\n");
out.push(
  table(
    ["Metric", "Median change", "95% interval", ...CATEGORIES],
    METRICS.map(([name, value]) => {
      const all = ratios(questions, value);
      const [low, high] = interval(all);
      const byCategory = CATEGORIES.map((c) => {
        const subset = questions.filter((q) => q.category === c);
        return subset.length ? percent(median(ratios(subset, value))) : "n/a";
      });
      return [name, percent(median(all)), `${percent(low)} to ${percent(high)}`, ...byCategory];
    }),
  ),
);

if (scores.size) {
  const score = (subset, arm) => {
    const values = subset.flatMap((q) => q[arm]).map((r) => scores.get(r.id)).filter((s) => s !== undefined);
    return values.length ? `${(mean(values) * 100).toFixed(0)}%` : "n/a";
  };
  out.push("\n### Correctness: share of rubric facts in the answer\n");
  out.push(
    table(
      ["Arm", "All", ...CATEGORIES],
      [["A", "Without mem-port"], ["B", "With mem-port"]].map(([arm, label]) => [
        label,
        score(questions, arm),
        ...CATEGORIES.map((c) => score(questions.filter((q) => q.category === c), arm)),
      ]),
    ),
  );
}

const used = (subset) => {
  const b = subset.flatMap((q) => q.B);
  return b.length ? `${b.filter((r) => r.memportCalls > 0).length} of ${b.length}` : "n/a";
};
out.push(
  `\nRuns with mem-port available that called it: ${used(questions)} ` +
    `(${CATEGORIES.map((c) => `${c} ${used(questions.filter((q) => q.category === c))}`).join(", ")}).`,
);

out.push("\n### Per question, medians (without → with)\n");
out.push(
  table(
    ["Question", "Category", "Runs", ...METRICS.map(([name]) => name)],
    questions.map((q) => [
      q.id,
      q.category,
      `${q.A.length}/${q.B.length}`,
      ...METRICS.map(([, value, format]) => `${format(med(q.A, value))} → ${format(med(q.B, value))}`),
    ]),
  ),
);

if (seed.length) {
  const cost = seed.reduce((a, r) => a + r.costUsd, 0);
  const minutes = seed.reduce((a, r) => a + r.durationMs, 0) / 60_000;
  const saving = mean(questions.map((q) => med(q.A, (r) => r.costUsd) - med(q.B, (r) => r.costUsd)));
  out.push("\n### Cost of building the memory\n");
  out.push(
    `${seed.length} work sessions, $${cost.toFixed(2)}, ${minutes.toFixed(0)} minutes. That work is normally done anyway; ` +
      `if it is charged to memory alone, ` +
      (saving > 0
        ? `it pays for itself after about ${Math.ceil(cost / saving)} questions (mean saving $${saving.toFixed(3)} each).`
        : `it never pays for itself: a question cost $${(-saving).toFixed(3)} more on average with mem-port.`),
  );
}

console.log(out.join("\n"));
