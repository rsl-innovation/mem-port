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
const ARMS = { A: "Without mem-port", B: "With mem-port", C: "Decisions in a markdown file" };
const ALL_CATEGORIES = ["covered", "adjacent", "control", "why"];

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
const graded = new Map(readJsonl(input.replace(/\.jsonl$/, ".judged.jsonl")).map((r) => [r.id, r]));
const scores = new Map([...graded].map(([id, r]) => [id, r.score]));
const arms = Object.keys(ARMS).filter((arm) => runs.some((r) => r.arm === arm));
const CATEGORIES = ALL_CATEGORIES.filter((c) => runs.some((r) => r.category === c));
const seed = readJsonl(path.join(HERE, "results", "seed.jsonl"));

const questions = [...new Set(runs.map((r) => r.question))]
  .map((id) => {
    const of = (arm) => runs.filter((r) => r.question === id && r.arm === arm);
    return { id, category: runs.find((r) => r.question === id).category, ...Object.fromEntries(arms.map((a) => [a, of(a)])) };
  })
  .filter((q) => arms.every((arm) => q[arm].length))
  .sort((a, b) => CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) || a.id.localeCompare(b.id));

const med = (runsOfArm, value) => median(runsOfArm.map(value));
const ratios = (subset, value, base) => subset.map((q) => med(q.B, value) / med(q[base], value));

// The size test compares the two ways of holding decisions at each size, so it gets its own tables.
if (runs.some((r) => r.size)) {
  const sizes = [...new Set(runs.map((r) => r.size))].sort((a, b) => a - b);
  const compared = Object.keys(ARMS).filter((arm) => runs.some((r) => r.arm === arm));
  const [tokens, cost, time] = METRICS;
  const rows = sizes.flatMap((size) =>
    compared.map((arm) => {
      const cell = runs.filter((r) => r.size === size && r.arm === arm);
      if (!cell.length) return [size, ARMS[arm], 0, "n/a", "n/a", "n/a", "n/a", "n/a", "n/a"];
      const marks = cell.map((r) => scores.get(r.id)).filter((s) => s !== undefined);
      return [
        size,
        ARMS[arm],
        cell.length,
        marks.length ? `${(mean(marks) * 100).toFixed(0)}%` : "n/a",
        marks.length ? `${marks.filter((s) => s === 1).length} of ${marks.length}` : "n/a",
        ...[cost, time, tokens].map(([, value, format]) => format(median(cell.map(value)))),
        // What a user pays over many questions: a median hides the runs where the whole file was read.
        cost[2](mean(cell.map(cost[1]))),
      ];
    }),
  );
  console.log(
    `${runs.length} runs. Excluded: ${all.length - all.filter((r) => r.ok).length} failed, ` +
      `${latest.length - runs.length} that reached outside the checkout.\n`,
  );
  console.log(table(["Decisions", "Held in", "Runs", "Correct facts", "Fully correct", cost[0], time[0], tokens[0], "Mean cost (USD)"], rows));

  const kinds = [...new Set(runs.map((r) => r.category))];
  if (kinds.length > 1) {
    const byKind = kinds.flatMap((kind) =>
      compared.map((arm) => {
        const cell = runs.filter((r) => r.category === kind && r.arm === arm);
        const marks = cell.map((r) => scores.get(r.id)).filter((s) => s !== undefined);
        return [
          kind,
          ARMS[arm],
          marks.length ? `${(mean(marks) * 100).toFixed(0)}%` : "n/a",
          `${marks.filter((s) => s === 1).length} of ${marks.length}`,
          cost[2](mean(cell.map(cost[1]))),
        ];
      }),
    );
    console.log("\n### By kind of question, all sizes\n");
    console.log(table(["Kind", "Held in", "Correct facts", "Fully correct", "Mean cost (USD)"], byKind));
  }
  process.exit(0);
}

const out = [];
out.push(
  `${runs.length} runs over ${questions.length} questions. Excluded: ${all.length - all.filter((r) => r.ok).length} failed, ` +
    `${latest.length - runs.length} that reached outside the checkout.`,
);

for (const base of arms.filter((arm) => arm !== "B")) {
  out.push(`\n### With mem-port compared with: ${ARMS[base].toLowerCase()}\n`);
  out.push(
    table(
      ["Metric", "Median change", "95% interval", ...CATEGORIES],
      METRICS.map(([name, value]) => {
        const every = ratios(questions, value, base);
        const [low, high] = interval(every);
        const byCategory = CATEGORIES.map((c) =>
          percent(median(ratios(questions.filter((q) => q.category === c), value, base))),
        );
        return [name, percent(median(every)), `${percent(low)} to ${percent(high)}`, ...byCategory];
      }),
    ),
  );
}

if (scores.size) {
  const score = (subset, arm) => {
    const values = subset.flatMap((q) => q[arm]).map((r) => scores.get(r.id)).filter((s) => s !== undefined);
    return values.length ? `${(mean(values) * 100).toFixed(0)}%` : "n/a";
  };
  out.push("\n### Correctness: share of rubric facts in the answer\n");
  out.push(
    table(
      ["Arm", "All", ...CATEGORIES],
      arms.map((arm) => [
        ARMS[arm],
        score(questions, arm),
        ...CATEGORIES.map((c) => score(questions.filter((q) => q.category === c), arm)),
      ]),
    ),
  );
  const invented = arms.map((arm) => {
    const answers = questions.flatMap((q) => q[arm]).filter((r) => r.category === "why" && graded.has(r.id));
    return answers.length ? `${ARMS[arm]}: ${answers.filter((r) => graded.get(r.id).invented?.length).length} of ${answers.length}` : null;
  });
  if (invented.some(Boolean)) out.push(`\nAnswers that gave a made-up reason as the team's own. ${invented.filter(Boolean).join("; ")}.`);
}

const used = (subset) => {
  const b = subset.flatMap((q) => q.B);
  return b.length ? `${b.filter((r) => r.memportCalls > 0).length} of ${b.length}` : "n/a";
};
out.push(
  `\nRuns with mem-port available that called it: ${used(questions)} ` +
    `(${CATEGORIES.map((c) => `${c} ${used(questions.filter((q) => q.category === c))}`).join(", ")}).`,
);

out.push(`\n### Per question, medians (${arms.map((a) => ARMS[a].toLowerCase()).join(" → ")})\n`);
out.push(
  table(
    ["Question", "Category", "Runs", ...METRICS.map(([name]) => name)],
    questions.map((q) => [
      q.id,
      q.category,
      arms.map((a) => q[a].length).join("/"),
      ...METRICS.map(([, value, format]) => arms.map((a) => format(med(q[a], value))).join(" → ")),
    ]),
  ),
);

if (seed.length && !CATEGORIES.includes("why")) {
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
