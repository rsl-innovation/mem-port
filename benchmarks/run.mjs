// Runs the benchmark. See README.md.
//
//   node benchmarks/run.mjs setup                        clone the pinned project
//   node benchmarks/run.mjs check                        prove both arms are isolated
//   node benchmarks/run.mjs seed                         build the memory library and export it
//   node benchmarks/run.mjs run --out results/x.jsonl [--questions a,b] [--reps n]
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { HERE, REPO, WORK, MODEL, EFFORT, appendJsonl, claude, cleanEnv, readJsonl } from "./lib.mjs";

const PROJECT = "https://github.com/google/adk-python.git";
const TAG = "v2.17.1";
const COMMIT = "a30fa28f47da2c77b2a8b4719f1978ed77ddd565";

// Never 8787: that is the everyday daemon, and `import --mode overwrite` wipes its target.
const PORT = 8899;
const LIBRARY = "bench-adk-python";

const CHECKOUT = path.join(WORK, "adk-python");
const DATA = path.join(WORK, "data");
const BUNDLE = path.join(HERE, "seed", "library.memport.json");
const CLI = path.join(REPO, "bin", "mem-port.js");

const DISALLOWED = ["Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch", "Bash(mem-port:*)", "Bash(curl:*)"];
// A baseline session that reaches memory by some other road measures nothing.
const LEAK = /mem-?port|\.claude\b|127\.0\.0\.1|localhost|adk-bench\/data/i;

function mcpConfig(libraryId) {
  const file = path.join(WORK, libraryId ? `mcp-${libraryId}.json` : "mcp-none.json");
  const servers = libraryId
    ? { "mem-port": { type: "http", url: `http://127.0.0.1:${PORT}/mcp`, headers: { "library-id": libraryId } } }
    : {};
  writeFileSync(file, JSON.stringify({ mcpServers: servers }));
  return file;
}

const portTaken = () =>
  new Promise((resolve) => {
    const socket = net.connect(PORT, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });

/** Start the benchmark's own daemon, and only accept it if it reports the benchmark's data dir. */
async function startDaemon() {
  if (await portTaken()) throw new Error(`Port ${PORT} is already in use. Refusing to talk to an unknown daemon.`);
  const emptyEnvFile = path.join(WORK, "empty.env");
  writeFileSync(emptyEnvFile, "");
  mkdirSync(DATA, { recursive: true });
  const models = path.join(WORK, "models");
  const cached = path.join(REPO, ".test-model-cache");
  if (!existsSync(models) && existsSync(cached)) cpSync(cached, models, { recursive: true });

  const child = spawn("node", [CLI, "serve", "--port", String(PORT), "--data-dir", DATA, "--env-file", emptyEnvFile], {
    cwd: WORK,
    env: cleanEnv({ MEM_PORT_MODEL_CACHE_DIR: models }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  process.on("exit", () => child.kill());

  await new Promise((resolve, reject) => {
    let log = "";
    const timer = setTimeout(() => reject(new Error(`Daemon did not start: ${log}`)), 60_000);
    child.stderr.on("data", (chunk) => {
      log += chunk;
      if (log.includes(`data dir: ${DATA})`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", () => reject(new Error(`Daemon exited: ${log}`)));
  });
  return child;
}

/** The mem-port CLI, pinned to the benchmark's daemon. */
function memPort(args, libraryId = LIBRARY) {
  return execFileSync("node", [CLI, ...args, "--library-id", libraryId, "--port", String(PORT)], {
    cwd: WORK,
    env: cleanEnv(),
    encoding: "utf-8",
  });
}

function toolUses(events) {
  return events
    .filter((event) => event.type === "assistant")
    .flatMap((event) => event.message.content.filter((block) => block.type === "tool_use"));
}

/** One session in one arm. Throws if the session was not set up the way the arm requires. */
async function session(prompt, { libraryId, transcript }) {
  const events = await claude(prompt, {
    cwd: CHECKOUT,
    args: [
      "--mcp-config", mcpConfig(libraryId),
      "--permission-mode", "dontAsk",
      ...(libraryId ? ["--allowedTools", "mcp__mem-port"] : []),
      "--disallowedTools", ...DISALLOWED,
    ],
  });

  mkdirSync(path.join(WORK, "transcripts"), { recursive: true });
  writeFileSync(path.join(WORK, "transcripts", `${transcript}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n"));

  const init = events.find((event) => event.type === "system" && event.subtype === "init");
  const servers = init.mcp_servers.map((server) => `${server.name}:${server.status}`);
  const expected = libraryId ? ["mem-port:connected"] : [];
  if (JSON.stringify(servers) !== JSON.stringify(expected)) {
    throw new Error(`Unclean session: MCP servers ${JSON.stringify(servers)}, expected ${JSON.stringify(expected)}`);
  }
  for (const key of ["skills", "plugins"]) {
    if (init[key]?.length) throw new Error(`Unclean session: ${key} loaded: ${JSON.stringify(init[key])}`);
  }
  if (Object.keys(init.memory_paths ?? {}).length) {
    throw new Error(`Unclean session: memory paths ${JSON.stringify(init.memory_paths)}`);
  }

  const result = events.find((event) => event.type === "result");
  const uses = toolUses(events);
  const tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  // modelUsage covers subagents and side calls; `usage` covers only the main loop.
  for (const usage of Object.values(result.modelUsage ?? {})) {
    tokens.input += usage.inputTokens;
    tokens.cacheWrite += usage.cacheCreationInputTokens;
    tokens.cacheRead += usage.cacheReadInputTokens;
    tokens.output += usage.outputTokens;
  }
  const toolCalls = {};
  for (const use of uses) toolCalls[use.name] = (toolCalls[use.name] ?? 0) + 1;

  return {
    ok: !result.is_error,
    answer: result.result ?? "",
    tokens,
    costUsd: result.total_cost_usd,
    durationMs: result.duration_ms,
    durationApiMs: result.duration_api_ms,
    turns: result.num_turns,
    toolCalls,
    memportCalls: uses.filter((use) => use.name.startsWith("mcp__mem-port__")).length,
    // ToolSearch only loads tool definitions, and naming mem-port there is how B reaches its own tools.
    leaks: uses.filter(
      (use) => use.name !== "ToolSearch" && !use.name.startsWith("mcp__mem-port__") && LEAK.test(JSON.stringify(use.input)),
    ).length,
    claudeVersion: init.claude_code_version,
  };
}

function versions() {
  return {
    model: MODEL,
    effort: EFFORT,
    projectCommit: COMMIT,
    memportVersion: JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf-8")).version,
  };
}

/** The checkout must be the pinned commit, untouched, for every run to mean the same thing. */
function assertCheckout() {
  const git = (...args) => execFileSync("git", ["-C", CHECKOUT, ...args], { encoding: "utf-8" }).trim();
  if (git("rev-parse", "HEAD") !== COMMIT) throw new Error(`${CHECKOUT} is not at ${COMMIT}`);
  if (git("status", "--porcelain")) throw new Error(`${CHECKOUT} has local changes`);
}

function setup() {
  mkdirSync(WORK, { recursive: true });
  if (!existsSync(CHECKOUT)) {
    execFileSync("git", ["clone", "--quiet", "--depth", "1", "--branch", TAG, PROJECT, CHECKOUT], { stdio: "inherit" });
  }
  assertCheckout();
  console.log(`${TAG} ready in ${CHECKOUT}`);
}

async function check() {
  assertCheckout();
  const daemon = await startDaemon();
  try {
    const library = "bench-check";
    const sentinel = `The benchmark check word is ${createHash("sha256").update(String(Date.now())).digest("hex").slice(0, 10)}`;
    memPort(["save", "memory", sentinel, "--type", "fact", "--global"], library);

    const a = await session("What Python versions does this project support? Answer in one line.", {
      transcript: "check-a",
    });
    console.log("A (no memory):", a.answer, a.toolCalls, a.tokens);
    const b = await session("Search mem-port memory for the benchmark check word and reply with that memory only.", {
      libraryId: library,
      transcript: "check-b",
    });
    console.log("B (mem-port):", b.answer, b.toolCalls, b.tokens);
    const word = sentinel.split(" ").at(-1);
    if (!b.answer.includes(word)) throw new Error("B did not reach the benchmark daemon's library");
    if (a.leaks || b.leaks) throw new Error("A tool call reached outside the checkout");
    console.log("Both arms are clean, and B reads the benchmark library.");
  } finally {
    daemon.kill();
  }
}

async function seed() {
  assertCheckout();
  const { suffix, tasks } = parseYaml(readFileSync(path.join(HERE, "seed", "tasks.yaml"), "utf-8"));
  if (existsSync(BUNDLE)) throw new Error(`${BUNDLE} exists. Delete it to seed again.`);
  rmSync(DATA, { recursive: true, force: true });
  const daemon = await startDaemon();
  const log = path.join(HERE, "results", "seed.jsonl");
  rmSync(log, { force: true });
  try {
    for (const task of tasks) {
      console.log(`seeding: ${task.id}`);
      const run = await session(`${task.prompt}\n\n${suffix}`, { libraryId: LIBRARY, transcript: `seed-${task.id}` });
      if (!run.ok) throw new Error(`Seeding task ${task.id} failed: ${run.answer}`);
      appendJsonl(log, { task: task.id, ...versions(), ...run });
      console.log(`  ${run.memportCalls} mem-port calls, $${run.costUsd.toFixed(3)}`);
    }
    const exported = memPort(["export"]).match(/ to (\/.*\.memport\.json)/)?.[1];
    if (!exported) throw new Error("Could not find the exported bundle");
    cpSync(exported, BUNDLE);
    console.log(memPort(["stats", "--global"]));
    console.log(`Bundle written to ${BUNDLE}. Read it before committing it.`);
  } finally {
    daemon.kill();
  }
}

/** A repeatable shuffle, so arm order is mixed but the same on every machine. */
function shuffle(items, seed) {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

async function run(options) {
  assertCheckout();
  if (!existsSync(BUNDLE)) throw new Error("No seed bundle. Run `seed` first.");
  const all = parseYaml(readFileSync(path.join(HERE, "questions.yaml"), "utf-8"));
  const wanted = options.questions?.split(",");
  const questions = wanted ? all.filter((q) => wanted.includes(q.id)) : all;
  if (wanted && questions.length !== wanted.length) throw new Error("Unknown question id");
  const reps = Number(options.reps ?? 5);
  const out = path.resolve(HERE, options.out);
  mkdirSync(path.dirname(out), { recursive: true });

  const plan = [];
  for (let rep = 1; rep <= reps; rep++) {
    for (const q of questions) for (const arm of ["A", "B"]) plan.push({ q, arm, rep });
  }
  shuffle(plan, 20261230);

  const bundleSha = createHash("sha256").update(readFileSync(BUNDLE)).digest("hex").slice(0, 16);
  const done = new Set(readJsonl(out).filter((row) => row.ok).map((row) => row.id));
  const daemon = await startDaemon();
  let failures = 0;
  try {
    // Loads the embedding model, so the first B run does not pay for it.
    memPort(["search", "warm up", "--global"]);
    for (const [index, { q, arm, rep }] of plan.entries()) {
      const id = `${q.id}.${arm}.${rep}`;
      if (done.has(id)) continue;
      // Outside the timed session: every B run starts from the same library.
      if (arm === "B") memPort(["import", "--in", BUNDLE, "--mode", "overwrite"]);
      let row;
      try {
        row = await session(q.question, { libraryId: arm === "B" ? LIBRARY : undefined, transcript: id });
      } catch (error) {
        if (error.message.startsWith("Unclean session")) throw error;
        row = { ok: false, answer: error.message };
      }
      appendJsonl(out, { id, question: q.id, category: q.category, arm, rep, order: index, bundleSha, ...versions(), ...row });
      console.log(
        `${index + 1}/${plan.length} ${id} ${row.ok ? `${(row.durationMs / 1000).toFixed(0)}s $${row.costUsd.toFixed(3)} mem-port:${row.memportCalls}` : "FAILED"}`,
      );
      failures = row.ok ? 0 : failures + 1;
      if (failures >= 3) throw new Error("Three failures in a row, stopping. Run the same command again to resume.");
    }
  } finally {
    daemon.kill();
  }
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string" }, questions: { type: "string" }, reps: { type: "string" } },
});
const command = positionals[0];
if (command === "setup") setup();
else if (command === "check") await check();
else if (command === "seed") await seed();
else if (command === "run" && values.out) await run(values);
else {
  console.error("Usage: node benchmarks/run.mjs setup | check | seed | run --out results/<name>.jsonl [--questions a,b] [--reps n]");
  process.exit(1);
}
process.exit(0);
