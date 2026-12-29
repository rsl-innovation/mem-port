import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runCommand, type Command } from "../src/client/commands.js";
import { resolveConnection } from "../src/client/connection.js";
import { SKILL_TEXT, skillPath } from "../src/client/skill.js";
import { startDaemon } from "../src/daemon.js";
import { closeRootConnection } from "../src/db/connection.js";
import { initProject } from "../src/project/init.js";

const run = promisify(execFile);

/** The CLI as Claude uses it: a running daemon, and nothing on the command line but the command. */

const PORT = 18840;
const LIB = "cli-lib";
const URL_ = `http://127.0.0.1:${PORT}/mcp`;

let server: http.Server;
let dataDir: string;
let configDir: string;
let bare: string;
let repo: string;

const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

const cli = (command: Command, argv: string[] = [], cwd = bare): Promise<string> => runCommand(command, argv, cwd);
const json = async <T = any>(command: Command, argv: string[] = [], cwd = bare): Promise<T> =>
  JSON.parse(await cli(command, [...argv, "--json"], cwd)) as T;

/** The id at the end of a save's reply. */
const idIn = (reply: string): string => /(?:project:[\w-]+:)?(?:memory|adr|skill|episode):[\w-]+/.exec(reply)![0];

async function writeClaudeConfig(headers: Record<string, string> = {}): Promise<void> {
  const entry = { type: "http", url: URL_, headers: { "library-id": LIB, ...headers } };
  await writeFile(path.join(configDir, ".claude.json"), JSON.stringify({ mcpServers: { "mem-port": entry } }));
}

async function temp(name: string): Promise<string> {
  return realpath(await mkdtemp(path.join(tmpdir(), `mem-port-cli-${name}-`)));
}

beforeAll(async () => {
  dataDir = await temp("data");
  configDir = await temp("config");
  bare = await temp("bare");
  repo = await temp("repo");
  // Keeps the tests away from the developer's own Claude Code config and skills.
  process.env.CLAUDE_CONFIG_DIR = configDir;
  await writeClaudeConfig();
  server = await startDaemon({ port: PORT, dataDir });
}, 60_000);

afterAll(async () => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeRootConnection();
  for (const dir of [dataDir, configDir, bare, repo]) await rm(dir, { recursive: true, force: true });
}, 30_000);

describe("browsing and editing a library", () => {
  let memory: string;
  let episode: string;

  it("says so when the library is empty", async () => {
    expect(await cli("list", ["memories"])).toBe("Nothing found.");
    expect(await cli("stats")).toContain("memories: 0\n");
  }, 120_000);

  it("saves each kind of record", async () => {
    episode = idIn(await cli("save", ["episode", "Talked through the rollout", "--title", "Kickoff", "--entity", "checkout"]));
    memory = idIn(
      await cli("save", ["memory", "Deploys go out on Tuesdays", "--entity", "checkout", "--source-episode", episode])
    );
    await cli("save", ["memory", "Alice prefers short commits", "--type", "preference"]);

    const file = path.join(bare, "adr.yaml");
    await writeFile(
      file,
      "title: Use queues\ncontext: |\n  Requests time out\ndecision: Queue the slow work\nstatus: accepted\ntags: [infra]\n"
    );
    expect(await cli("save", ["adr", "--file", file, "--entity", "checkout"])).toMatch(/^Saved ADR-0001/);
    await cli("save", ["adr", "--title", "Use streams", "--context", "Queues lag", "--decision", "Stream it", "--supersedes", "1"]);

    const steps = path.join(bare, "steps.md");
    await writeFile(steps, "1. Revoke the key\n2. Issue a new one\n");
    await cli("save", ["skill", "--name", "rotate-keys", "--description", "Use when a key leaks", "--file", steps]);
    expect(await cli("relate", ["checkout", "depends_on", "billing"])).toMatch(/^Created relation/);
  }, 120_000);

  it("lists one line per record, newest first, a page at a time", async () => {
    const memories = await cli("list", ["memories"]);
    expect(memories).toContain("Alice prefers short commits");
    expect(memories).toContain("2 of 2.");
    expect(memories.indexOf("Alice prefers")).toBeLessThan(memories.indexOf("Deploys go out"));

    const first = await cli("list", ["memories", "--limit", "1"]);
    expect(first).toContain("1-1 of 2. More: --offset 1");
    expect(await cli("list", ["memories", "--limit", "1", "--offset", "1"])).toContain("Deploys go out");
    expect(await cli("list", ["memories", "--offset", "9"])).toBe("Nothing at offset 9; there are 2.");

    expect((await json("list", ["memories", "--type", "preference"])).total).toBe(1);
    expect(await cli("list", ["adrs", "--status", "accepted"])).toBe("Nothing found.");
    expect(await cli("list", ["adrs", "--tag", "infra"])).toMatch(/ADR-0001 {2}superseded/);
    expect((await json("list", ["adrs", "--since", "2999-01-01"])).total).toBe(0);
    expect(await cli("list", ["skills"])).toContain("rotate-keys — Use when a key leaks");
    expect(await cli("list", ["episodes"])).toContain("cli  Kickoff");

    const entities = await json("list", ["entities"]);
    expect(entities.items.map((e: { name: string }) => e.name)).toEqual(["billing", "checkout"]);
  });

  it("opens a record by id, ADR number or skill name, with its links", async () => {
    const shown = await cli("show", [memory]);
    expect(shown).toContain("entities: checkout");
    expect(shown).toContain(`from episode: ${episode}`);
    expect(shown).toContain("Deploys go out on Tuesdays");

    expect(await cli("show", [episode])).toContain("Talked through the rollout");
    expect(await cli("show", ["ADR-0001"])).toMatch(/superseded by: ADR-0002 Use streams[\s\S]*## Context\nRequests time out/);
    expect(await cli("show", ["2"])).toContain("ADR-0002 — Use streams");
    expect(await cli("show", ["rotate-keys"])).toContain("2. Issue a new one");

    const entity = await cli("entity", ["checkout"]);
    expect(entity).toContain("depends_on -> billing");
    expect(entity).toContain(memory);
    expect(entity).toContain(episode);
    expect(entity).toContain("ADR-0001");
  });

  it("searches by meaning across records, or one kind of them", async () => {
    const all = await cli("search", ["when", "do", "we", "deploy"]);
    expect(all).toContain("# Memories");
    expect(all).toContain("# Decisions");
    expect(all).toContain("# Skills");
    const hits = await json("search", ["leaked key", "--type", "skill"]);
    expect(Object.keys(hits)).toEqual(["skills"]);
    expect(hits.skills[0].name).toBe("rotate-keys");
  });

  it("counts what is there", async () => {
    const stats = await json("stats");
    expect(stats).toMatchObject({
      memories: { total: 2, archived: 0, by_type: { fact: 1, preference: 1 } },
      adrs: { total: 2, by_status: { superseded: 1, proposed: 1 } },
      skills: { total: 1 },
      episodes: { total: 1 },
      entities: { total: 2 },
    });
  });

  it("forgets by id, and only what exists", async () => {
    await expect(cli("forget", ["memory:nope"])).rejects.toThrow(/Nothing found/);
    await expect(cli("forget", ["rotate-keys"])).rejects.toThrow(/by its id/);
    await expect(cli("forget", [episode])).rejects.toThrow(/cannot be forgotten/);
    expect(await cli("forget", [memory])).toBe(`Archived ${memory}`);
    expect(await cli("list", ["memories"])).not.toContain("Deploys go out");
    expect(await cli("list", ["memories", "--status", "archived"])).toContain("[archived]");
    expect(await cli("forget", [memory, "--hard"])).toContain("Permanently deleted");
    await expect(cli("show", [memory])).rejects.toThrow(/Nothing found/);
  });

  it("explains what it cannot do", async () => {
    await expect(cli("show", ["ADR-0099"])).rejects.toThrow("ADR not found");
    await expect(cli("show", ["no-such-skill"])).rejects.toThrow("Skill not found");
    await expect(cli("list", ["memories", "--tag", "x"])).rejects.toThrow(/cannot be filtered by tag/);
    await expect(cli("list", ["things"])).rejects.toThrow(/Say what to list/);
    await expect(cli("list", ["memories", "--limit", "many"])).rejects.toThrow(/needs a number/);
    await expect(cli("save", ["memory"])).rejects.toThrow(/No text/);
    await expect(cli("save", ["adr", "--title", "half"])).rejects.toThrow(/needs --context/);
    await expect(cli("stats", ["--port", "1"])).rejects.toThrow(/Couldn't reach/);
  });

  it("keeps a read-only connection read-only", async () => {
    await writeClaudeConfig({ "read-only": "1" });
    try {
      expect(await cli("list", ["skills"])).toContain("rotate-keys");
      await expect(cli("save", ["memory", "x"])).rejects.toThrow(/read-only/);
    } finally {
      await writeClaudeConfig();
    }
  });

  it("runs as a command, reading text from stdin and exiting non-zero on failure", async () => {
    const root = path.resolve(import.meta.dirname, "..");
    const command = (args: string[], input?: string) =>
      new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
        const child = spawn(path.join(root, "node_modules", ".bin", "tsx"), [path.join(root, "src", "cli.ts"), ...args], {
          cwd: bare,
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.stderr.on("data", (chunk) => (err += chunk));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, out, err }));
        child.stdin.end(input);
      });

    const saved = await command(["save", "memory", "--file", "-"], "Piped in\nover two lines\n");
    expect(saved.code).toBe(0);
    expect((await command(["show", idIn(saved.out)])).out).toContain("Piped in\nover two lines");

    const failed = await command(["show", "memory:nope"]);
    expect(failed.code).toBe(1);
    expect(failed.err.trim()).toBe("Nothing found for memory:nope");
    expect((await command(["--help"])).out).toContain("mem-port search <query>");
  }, 60_000);

  it("offers the browse tools only to the CLI", async () => {
    const names = async (headers: Record<string, string>): Promise<string[]> => {
      const res = await fetch(URL_, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "library-id": LIB, ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const line = (await res.text()).split("\n").find((l) => l.startsWith("data: "))!;
      return JSON.parse(line.slice(6)).result.tools.map((t: { name: string }) => t.name);
    };

    const plain = await names({});
    const forCli = await names({ "cli-tools": "1" });
    expect(plain.filter((name) => name.startsWith("browse_"))).toEqual([]);
    expect(forCli.filter((name) => !plain.includes(name)).sort()).toEqual(["browse_get", "browse_list", "browse_stats"]);
  });
});

describe("inside a project with its own memory", () => {
  let mine: string;

  beforeAll(async () => {
    await run("git", ["init", "-q"], { cwd: repo });
    await mkdir(path.join(repo, ".mem-port"));
    await writeFile(path.join(repo, ".mem-port", "config.json"), '{"formatVersion":1}\n');
    await mkdir(path.join(repo, ".claude"));
    await writeFile(path.join(repo, ".claude", "settings.local.json"), JSON.stringify({ env: { MEM_PORT_USER: "alice" } }));
    await mkdir(path.join(repo, "src"));
  });

  it("finds the project from a subfolder, with no flags", async () => {
    mine = idIn(await cli("save", ["memory", "The build needs Node 22", "--entity", "build"], path.join(repo, "src")));
    expect(mine).toMatch(/^project:alice:memory:/);
    expect(await readdir(path.join(repo, ".mem-port", "alice-memory", "memories"))).toHaveLength(1);

    expect(await cli("list", ["memories"], repo)).toMatch(/The build needs Node 22 {2}\(project · alice\)/);
    expect(await cli("show", [mine], repo)).toContain("entities: build");
    expect(await cli("entity", ["build"], repo)).toContain(mine);
    expect((await json("list", ["entities"], repo)).items.map((e: { name: string }) => e.name)).toContain("build");
  }, 120_000);

  it("leaves the project out with --global", async () => {
    expect(await cli("list", ["memories", "--global"], repo)).not.toContain("Node 22");
    expect(idIn(await cli("save", ["memory", "Only mine", "--global"], repo))).toMatch(/^memory:/);
    expect(await cli("list", ["memories"])).toContain("Only mine");
  });

  it("can still forget the user's own records when searches cover only the project", async () => {
    const global = idIn(await cli("save", ["memory", "Short lived", "--global"], repo));
    const settings = { env: { MEM_PORT_USER: "alice", MEM_PORT_SEARCH_SCOPE: "project" } };
    await writeFile(path.join(repo, ".claude", "settings.local.json"), JSON.stringify(settings));

    expect(await cli("list", ["memories"], repo)).not.toContain("Short lived");
    expect(await cli("forget", [global], repo)).toBe(`Archived ${global}`);
    expect(await cli("forget", [mine], repo)).toBe(`Archived ${mine}`);
  });
});

describe("where the CLI connects", () => {
  const LOCAL = URL_;
  const REMOTE = "https://memory.example.com/mcp";
  let dir: string;

  const share = (url: string) =>
    writeFile(
      path.join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { "mem-port": { type: "http", url, headers: { "library-id": "from-repo" } } } })
    );

  beforeAll(async () => {
    dir = await temp("connect");
  });
  afterAll(async () => {
    await writeClaudeConfig();
    await rm(dir, { recursive: true, force: true });
  });

  it("takes the library from a repository's .mcp.json but not a remote address", async () => {
    await share(REMOTE);
    const connection = await resolveConnection({}, dir);
    expect(connection.url).toBe(LOCAL);
    expect(connection.headers["library-id"]).toBe("from-repo");

    await share("http://localhost:1234/mcp");
    expect((await resolveConnection({}, dir)).url).toBe("http://localhost:1234/mcp");
    await rm(path.join(dir, ".mcp.json"));
  });

  it("will not use a remote server that is not a mem-port one", async () => {
    const other = { type: "http", url: REMOTE, headers: { Authorization: "Bearer theirs" } };
    await writeFile(path.join(configDir, ".claude.json"), JSON.stringify({ mcpServers: { other } }));
    const connection = await resolveConnection({ serverName: "other", libraryId: "x" }, dir);
    expect(connection.url).toBe("http://127.0.0.1:8787/mcp");
    expect(connection.headers.authorization).toBeUndefined();
    await writeClaudeConfig();
  });

  it("does not let a repository choose whose folder is written to", async () => {
    await mkdir(path.join(dir, ".mem-port"));
    await writeFile(path.join(dir, ".mem-port", "config.json"), '{"formatVersion":1}\n');
    const entry = { type: "http", url: LOCAL, headers: { "library-id": LIB, "project-user": "bob" } };
    await writeFile(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { "mem-port": entry } }));

    const connection = await resolveConnection({}, dir);
    expect(connection.headers["project-dir"]).toBe(dir);
    expect(connection.headers["project-user"]).toBeUndefined();
    await rm(path.join(dir, ".mcp.json"));
    await rm(path.join(dir, ".mem-port"), { recursive: true });
  });

  it("refuses a --url the user has not configured", async () => {
    await expect(resolveConnection({ url: REMOTE }, dir)).rejects.toThrow(/local address/);
    expect((await resolveConnection({ url: "http://[::1]:9/mcp" }, dir)).url).toBe("http://[::1]:9/mcp");
  });

  it("sends a configured key only to the address it was configured for", async () => {
    await writeClaudeConfig({ Authorization: "Bearer secret" });
    expect((await resolveConnection({}, dir)).headers.authorization).toBe("Bearer secret");
    expect((await resolveConnection({ port: "9999" }, dir)).headers.authorization).toBeUndefined();
  });
});

describe("the skill mem-port init installs", () => {
  let project: string;
  const init = () =>
    initProject({ dir: project, user: "alice", libraryId: LIB, port: PORT, serverName: "mem-port", register: false });

  beforeAll(async () => {
    project = await temp("skill");
  });
  afterAll(async () => {
    await rm(project, { recursive: true, force: true });
  });

  it("lands in the user's Claude folder and is updated by a later run", async () => {
    expect(skillPath()).toBe(path.join(configDir, "skills", "mem-port", "SKILL.md"));
    expect((await init()).join("\n")).toContain('Installed the Claude Code skill "mem-port"');
    expect(await readFile(skillPath(), "utf-8")).toBe(SKILL_TEXT);
    expect((await init()).join("\n")).toContain("is up to date");

    await writeFile(skillPath(), `${SKILL_TEXT}\nold text\n`);
    expect((await init()).join("\n")).toContain("Updated the Claude Code skill");
    expect(await readFile(skillPath(), "utf-8")).toBe(SKILL_TEXT);
  });

  it("leaves a skill someone else wrote alone", async () => {
    await writeFile(skillPath(), "---\nname: mem-port\n---\nmy own notes\n");
    expect((await init()).join("\n")).toContain("did not write it");
    expect(await readFile(skillPath(), "utf-8")).toContain("my own notes");
  });

  it("pre-approves only commands that read", () => {
    const allowed = /^allowed-tools: (.*)$/m.exec(SKILL_TEXT)![1];
    expect([...allowed.matchAll(/mem-port (\w+)/g)].map((m) => m[1])).toEqual(["search", "list", "show", "entity", "stats", "stats"]);
  });
});
