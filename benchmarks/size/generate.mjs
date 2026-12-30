// Writes distractors.jsonl: made-up decisions that pad the size test. The output is committed. A round only
// appends, so the smaller libraries of earlier rounds keep the same contents.
//
//   node benchmarks/size/generate.mjs
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HERE, WORK, claude, readJsonl } from "../lib.mjs";

const FIRST_AREAS = [
  "deployment and releases", "authentication and access control", "model selection and routing",
  "prompts and tone of voice", "the chat widget and its interface", "integrations with the CRM and order system",
  "shipping and returns handling", "testing and evaluating agents", "monitoring and alerting",
  "languages and localisation", "data privacy and redaction", "cost and capacity",
];
const MORE_AREAS = [
  "knowledge base content and freshness", "agent evaluation datasets and annotation", "billing and subscription questions",
  "incident response and on-call", "developer workflow and code review", "email and voice channels",
  "customer feedback and satisfaction scores", "rate limits and abuse prevention", "product catalogue and search",
  "scheduling and appointment booking", "analytics and reporting", "vendor and dependency choices",
];
// `total` is how many decisions the file holds once the round is done.
const ROUNDS = [
  { total: 594, areas: FIRST_AREAS, perArea: 55 },
  { total: 994, areas: MORE_AREAS, perArea: 42 },
];
// Anything that answers, or could contradict, a decision the benchmark asks about.
const EXCLUDED = /audit|compaction|redis|session ?(stor|service)|triage|refund.{0,60}approv|approv.{0,60}refund|tool.{0,20}timeout|timeout.{0,20}tool/i;
const SCHEMA = {
  type: "object",
  properties: {
    decisions: {
      type: "array",
      items: {
        type: "object",
        properties: { title: { type: "string" }, decision: { type: "string" }, reason: { type: "string" }, rejected: { type: "string" } },
        required: ["title", "decision", "reason", "rejected"],
      },
    },
  },
  required: ["decisions"],
};

const cwd = path.join(WORK, "judge");
mkdirSync(cwd, { recursive: true });
const noServers = path.join(WORK, "mcp-none.json");
writeFileSync(noServers, JSON.stringify({ mcpServers: {} }));

const file = path.join(HERE, "size", "distractors.jsonl");
let cost = 0;
for (const { total, areas, perArea } of ROUNDS) {
  const have = readJsonl(file);
  if (have.length >= total) continue;

  const batches = [];
  for (const area of areas) {
    const events = await claude(
      [
        "A fictional customer support team builds AI support agents with Google's Agent Development Kit.",
        `Write ${perArea} distinct decisions they made about ${area}. Each has a title of 2 to 6 words, a decision of one`,
        "sentence, a reason of one or two sentences with a concrete fact or number, and one sentence on what was",
        "rejected and why. Keep each record to 35 to 60 words in all. Vary the sentence openings.",
        "Never decide anything about: time limits on tool calls, audit logging, where conversations or sessions are",
        "stored, how conversation history is shortened, how specialist agents hand conversations back, or which",
        "refunds need a person's approval.",
      ].join("\n"),
      { cwd, args: ["--mcp-config", noServers, "--tools", "", "--json-schema", JSON.stringify(SCHEMA)] },
    );
    const result = events.find((event) => event.type === "result");
    if (result.is_error || !result.structured_output) throw new Error(`No decisions for ${area}: ${result.result}`);
    cost += result.total_cost_usd;
    batches.push(result.structured_output.decisions);
    console.log(`${area}: ${result.structured_output.decisions.length}`);
  }

  // Round-robin over the areas, so that even the smallest library spans several of them.
  const seen = new Set(have.map((item) => item.title.toLowerCase()));
  const out = [];
  for (let i = 0; have.length + out.length < total && batches.some((batch) => i < batch.length); i++) {
    for (const batch of batches) {
      const item = batch[i];
      if (!item || have.length + out.length >= total) continue;
      const key = item.title.toLowerCase();
      if (seen.has(key) || EXCLUDED.test(Object.values(item).join(" "))) continue;
      seen.add(key);
      out.push(item);
    }
  }
  if (have.length + out.length < total) throw new Error(`Only ${have.length + out.length} usable decisions, wanted ${total}`);
  appendFileSync(file, out.map((item) => `${JSON.stringify(item)}\n`).join(""));
  console.log(`${out.length} appended`);
}
console.log(`${readJsonl(file).length} in the file, $${cost.toFixed(2)}`);
