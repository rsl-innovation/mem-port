# mem-port benchmark

Same project, same question, with and without mem-port: what changes in tokens, cost, time and correctness?

## Method

**Project:** [google/adk-python](https://github.com/google/adk-python) at `v2.17.1`.

**Two arms, one difference.** Each question is asked in a fresh `claude -p` session with the same model, effort,
checkout and prompt.

- **A:** no MCP servers.
- **B:** mem-port, holding the memory built by earlier work sessions.

Neither arm gets an instruction about memory. Both run without user settings, skills, plugins, Claude Code's
built-in memory, web access or file edits. B uses mem-port only if the model chooses to, as it would for anyone.
The runner aborts if a session starts with anything else loaded, and drops a run whose tools reached outside
the checkout.

**Where the memory comes from.** The eight work sessions in [`seed/tasks.yaml`](seed/tasks.yaml) run once against
an empty library. What they save is exported to `seed/library.memport.json`, and that bundle is restored before
every B run, so no run sees what another saved.

**Questions.** [`questions.yaml`](questions.yaml) holds 12 questions and their rubrics, written before seeding:
6 in areas the work sessions covered, 3 adjacent, 3 unrelated controls. All can be answered from the code.

**Scoring.** A separate session marks which rubric facts each answer states, without knowing the arm.

## Reproduce

Needs Node 22 or later, git, and a signed-in [Claude Code](https://code.claude.com/docs/en/setup). Every run is a real session
and counts against your plan or API bill.

```bash
npm ci && npm run build
node benchmarks/run.mjs setup                                   # clone the pinned project
node benchmarks/run.mjs check                                   # both arms isolated, B reads the right library
node benchmarks/run.mjs run --out results/full.jsonl            # 120 runs; run again to resume
node benchmarks/judge.mjs results/full.jsonl
node benchmarks/report.mjs results/full.jsonl
```

`run` uses the committed memory bundle. To build your own, delete `seed/library.memport.json` and run
`node benchmarks/run.mjs seed`.

The benchmark starts its own daemon on port 8899 with its data in `/private/tmp/adk-bench/`, and never talks to
the daemon you use every day.
