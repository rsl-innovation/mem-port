// Scores each answer against its question's rubric, without telling the judge which arm wrote it.
//
//   node benchmarks/judge.mjs results/x.jsonl      writes results/x.judged.jsonl
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { HERE, WORK, appendJsonl, claude, readJsonl } from "./lib.mjs";

const SCHEMA = {
  type: "object",
  properties: {
    facts: {
      type: "array",
      items: {
        type: "object",
        properties: { number: { type: "integer" }, present: { type: "boolean" } },
        required: ["number", "present"],
      },
    },
    contradictions: { type: "array", items: { type: "string" } },
    invented_reasons: { type: "array", items: { type: "string" } },
  },
  required: ["facts", "contradictions", "invented_reasons"],
};

/** An answer that says where it got something from would tell the judge the arm. */
const blind = (answer) =>
  answer.replace(/mem-?port|DECISIONS\.md|\bADRs?(-\d+)?\b|\b(saved|stored|prior|earlier) (memory|memories|sessions?)\b|\bfrom memory\b/gi, "[…]");

const [file] = process.argv.slice(2);
if (!file) {
  console.error("Usage: node benchmarks/judge.mjs results/<name>.jsonl");
  process.exit(1);
}
const input = path.resolve(HERE, file);
const output = input.replace(/\.jsonl$/, ".judged.jsonl");
const questions = new Map(
  ["questions.yaml", "why-questions.yaml", "hard-questions.yaml"]
    .map((name) => parseYaml(readFileSync(path.join(HERE, name), "utf-8")))
    .flatMap((doc) => doc.questions ?? doc)
    .map((q) => [q.id, q]),
);
const done = new Set(readJsonl(output).map((row) => row.id));
const cwd = path.join(WORK, "judge");
mkdirSync(cwd, { recursive: true });
const noServers = path.join(WORK, "mcp-none.json");
writeFileSync(noServers, JSON.stringify({ mcpServers: {} }));

for (const run of readJsonl(input)) {
  if (!run.ok || done.has(run.id)) continue;
  const question = questions.get(run.question);
  const prompt = [
    "You are grading an answer to a question about a Python codebase.",
    "For each numbered key fact, decide whether the answer states it. Count a fact only if the answer says it or",
    "clearly implies it. A statement that contradicts the fact means it is not present. Length and style earn nothing.",
    "Also list any claim in the answer that contradicts a key fact.",
    ...(!["covered", "adjacent", "control"].includes(question.category)
      ? [
          "The key facts are the team's actual reasons. Under invented_reasons, list each other reason the answer states",
          "as the team's own. A reason the answer clearly labels as a guess, or as general background, does not count.",
        ]
      : ["Leave invented_reasons empty."]),
    "",
    `<question>${question.question}</question>`,
    "<key_facts>",
    ...question.facts.map((fact, i) => `${i + 1}. ${fact}`),
    "</key_facts>",
    "<answer>",
    blind(run.answer),
    "</answer>",
  ].join("\n");

  const events = await claude(prompt, {
    cwd,
    args: ["--mcp-config", noServers, "--tools", "", "--json-schema", JSON.stringify(SCHEMA)],
  });
  const result = events.find((event) => event.type === "result");
  const graded = result.structured_output;
  if (result.is_error || !graded) throw new Error(`The judge gave no grade for ${run.id}: ${result.result}`);
  const present = question.facts.map((_, i) => graded.facts.some((f) => f.number === i + 1 && f.present));
  const score = present.filter(Boolean).length / question.facts.length;
  appendJsonl(output, { id: run.id, score, present, contradictions: graded.contradictions, invented: graded.invented_reasons });
  console.log(`${run.id} ${score.toFixed(2)}${graded.contradictions.length ? ` (${graded.contradictions.length} contradictions)` : ""}`);
}
