import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { issueKey } from "../src/auth/secrets.js";
import { resolveConfig } from "../src/config.js";
import { startDaemon } from "../src/daemon.js";
import { closeRootConnection, getStoreProvider } from "../src/db/connection.js";
import { callTool, firstText, serverInstructions } from "../src/mcpClient.js";
import { initProject } from "../src/project/init.js";

const run = promisify(execFile);

/** Project memory as a client sees it: a running daemon and real MCP calls. */

const PORT = 18820;
const LIB = "scope-lib";
const URL_ = `http://127.0.0.1:${PORT}/mcp`;

let server: http.Server;
let dataDir: string;
let project: string;
let bare: string;

async function tool<T = any>(name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<T> {
  const text = firstText(await callTool(PORT, LIB, name, args, headers))!;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}

const alice = () => ({ "project-dir": project, "project-user": "alice" });
const bob = () => ({ "project-dir": project, "project-user": "bob" });

/** fetch will not let a caller set Host, which is the whole point of the check. */
function postStatus(headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path: "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "library-id": LIB, ...headers } },
      (res) => {
        res.resume();
        resolve(res.statusCode!);
      }
    );
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
  });
}

async function saveToolSchema(headers: Record<string, string>): Promise<string[]> {
  const res = await fetch(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "library-id": LIB, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const line = (await res.text()).split("\n").find((l) => l.startsWith("data: "))!;
  const tools = JSON.parse(line.slice(6)).result.tools as Array<{ name: string; inputSchema: { properties: object } }>;
  return Object.keys(tools.find((t) => t.name === "save_memory")!.inputSchema.properties);
}

beforeAll(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "mem-port-scope-data-"));
  project = await realpath(await mkdtemp(path.join(tmpdir(), "mem-port-scope-project-")));
  bare = await realpath(await mkdtemp(path.join(tmpdir(), "mem-port-scope-bare-")));
  await mkdir(path.join(project, ".mem-port"));
  await writeFile(path.join(project, ".mem-port", "config.json"), '{"formatVersion":1}\n');
  server = await startDaemon({ port: PORT, dataDir });
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeRootConnection();
  for (const dir of [dataDir, project, bare]) await rm(dir, { recursive: true, force: true });
}, 30_000);

describe("project memory over MCP", () => {
  it("saves project knowledge to files and preferences to the global library", async () => {
    const saved = await tool<string>("save_memory", { content: "The checkout service deploys on Fridays", entity_refs: ["checkout"] }, alice());
    const preference = await tool<string>("save_memory", { content: "Alice likes short commit messages", memory_type: "preference" }, alice());
    await tool("save_memory", { content: "A global note about checkout", scope: "global", entity_refs: ["checkout"] }, alice());

    expect(saved).toMatch(/^Saved memory project:alice:memory:/);
    expect(preference).toMatch(/^Saved memory memory:/);
    expect(await readdir(path.join(project, ".mem-port", "alice-memory", "memories"))).toHaveLength(1);
  }, 120_000);

  it("searches according to search-scope and labels each result", async () => {
    const search = (scope: string) =>
      tool<Array<{ content: string; origin?: string; author?: string }>>(
        "search_memory",
        { query: "checkout deploys" },
        { ...bob(), "search-scope": scope }
      );

    const both = await search("both");
    expect(both).toHaveLength(3);
    expect(both[0]).toMatchObject({ content: "The checkout service deploys on Fridays", origin: "project", author: "alice" });
    expect((await search("project")).map((r) => r.origin)).toEqual(["project"]);
    expect((await search("global")).map((r) => r.origin)).toEqual(["global", "global"]);
  });

  it("merges an entity known to both sides", async () => {
    const entity = await tool("get_entity", { name: "checkout" }, alice());
    expect(entity.mentioned_by_memories.map((m: { origin: string }) => m.origin).sort()).toEqual(["global", "project"]);
  });

  it("keeps a teammate's records read-only", async () => {
    const [mine] = await tool<Array<{ id: string }>>("search_memory", { query: "checkout deploys" }, { ...alice(), "search-scope": "project" });
    await expect(tool("forget_memory", { memory_id: mine.id }, bob())).rejects.toThrow(/belongs to alice/);
    expect(await tool("forget_memory", { memory_id: mine.id }, alice())).toBe(`Archived ${mine.id}`);
  });

  it("resolves skills by name to the project before the global library", async () => {
    const skill = { name: "release", description: "when releasing", content: "global steps" };
    await tool("save_skill", { ...skill, scope: "global" }, alice());
    await tool("save_skill", { ...skill, content: "project steps" }, alice());

    expect(await tool("get_skill", { name: "release" }, bob())).toMatchObject({ content: "project steps", author: "alice" });
    expect(await tool("get_skill", { name: "release" }, { ...bob(), "search-scope": "global" })).toMatchObject({ content: "global steps" });
    expect(await tool("list_skills", {}, bob())).toHaveLength(2);
    expect(await tool("save_skill", { ...skill, content: "revised" }, alice())).toMatch(/^Updated skill project:alice:skill:\S+$/);
  });

  it("records, supersedes and reads decisions", async () => {
    const adr = { title: "Use queues", context: "Requests time out", decision: "Queue the slow work", status: "accepted" };
    expect(await tool("save_adr", adr, alice())).toMatch(/^Saved ADR-0001 \(project:alice:adr:/);
    await tool("save_adr", { ...adr, title: "Use streams", supersedes: 1 }, bob());

    expect(await tool("get_adr", { number: 1 }, alice())).toMatchObject({ status: "superseded", author: "alice" });
    const listed = await tool<Array<{ title: string; author?: string }>>("list_adrs", {}, alice());
    expect(listed.map((a) => [a.title, a.author])).toEqual([
      ["Use streams", "bob"],
      ["Use queues", "alice"],
    ]);
    expect((await tool<unknown[]>("search_adrs", { query: "slow requests" }, alice())).length).toBe(2);
  });

  it("never answers a project-only search from the global library", async () => {
    const headers = { "project-dir": bare, "search-scope": "project" };
    await expect(tool("search_memory", { query: "checkout" }, headers)).rejects.toThrow(/unavailable/);
    await expect(tool("save_memory", { content: "x" }, headers)).rejects.toThrow(/mem-port init/);
    expect(await serverInstructions(URL_, { "library-id": LIB, ...headers })).toContain("Project memory is not available");
  });

  it("will not write project memory without a handle", async () => {
    await expect(tool("save_memory", { content: "anonymous" }, { "project-dir": project })).rejects.toThrow(/handle/);
    expect(await tool("search_adrs", { query: "queues" }, { "project-dir": project })).toBeTruthy();
  });

  it("changes nothing for a connection without a project", async () => {
    const [hit] = await tool<Array<Record<string, unknown>>>("search_memory", { query: "checkout" });
    expect(hit).not.toHaveProperty("origin");
    expect(await saveToolSchema({})).not.toContain("scope");
    expect(await saveToolSchema(alice())).toContain("scope");
    expect(await serverInstructions(URL_, { "library-id": LIB })).not.toContain("Project memory");
  });
});

describe("requests from a web page", () => {
  it("are rejected by Host or Origin", async () => {
    expect(await postStatus({})).toBe(200);
    expect(await postStatus({ host: `localhost:${PORT}` })).toBe(200);
    expect(await postStatus({ origin: "http://localhost:3000" })).toBe(200);
    expect(await postStatus({ host: "attacker.example" })).toBe(403);
    expect(await postStatus({ origin: "http://attacker.example" })).toBe(403);
    expect(await postStatus({ origin: "null" })).toBe(403);
  });

  it("can be allowed by name", () => {
    process.env.MEM_PORT_ALLOWED_HOSTS = "Host.Docker.Internal, proxy.local";
    try {
      expect(resolveConfig({ dataDir }).allowedHosts).toEqual(["host.docker.internal", "proxy.local"]);
    } finally {
      delete process.env.MEM_PORT_ALLOWED_HOSTS;
    }
  });
});

describe("mem-port init", () => {
  const init = (dir: string, options: Partial<Parameters<typeof initProject>[0]> = {}) =>
    initProject({ dir, user: "alice", libraryId: LIB, port: PORT, serverName: "mem-port", register: false, ...options });

  let repo: string;
  let configDir: string;
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

  beforeAll(async () => {
    repo = await realpath(await mkdtemp(path.join(tmpdir(), "mem-port-init-")));
    // Keeps the test away from the developer's own Claude Code config.
    configDir = await mkdtemp(path.join(tmpdir(), "mem-port-claude-config-"));
    process.env.CLAUDE_CONFIG_DIR = configDir;
    await run("git", ["init", "-q"], { cwd: repo });
    // A developer's global gitignore may already cover settings.local.json.
    await run("git", ["config", "core.excludesFile", "/dev/null"], { cwd: repo });
    await mkdir(path.join(repo, ".claude"));
    await writeFile(
      path.join(repo, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, env: { KEEP: "1" } })
    );
  });

  afterAll(async () => {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    for (const dir of [repo, configDir]) await rm(dir, { recursive: true, force: true });
  });

  it("sets up the folder and merges settings, and can be run again", async () => {
    await mkdir(path.join(repo, "nested"));
    const report = (await init(path.join(repo, "nested"), { searchScope: "project" })).join("\n");

    expect(report).toContain("Using the repository root");
    expect(report).toContain("claude mcp add-json mem-port");
    expect(report).toContain("is not ignored by git");
    expect(await readFile(path.join(repo, ".mem-port", "config.json"), "utf-8")).toBe('{"formatVersion":1}\n');
    expect(await readdir(path.join(repo, ".mem-port"))).toContain("alice-memory");

    const rerun = (await init(repo, { user: undefined })).join("\n");
    expect(rerun).not.toContain("already exists");
    expect(JSON.parse(await readFile(path.join(repo, ".claude", "settings.local.json"), "utf-8"))).toEqual({
      permissions: { allow: ["Bash(ls)"] },
      env: { KEEP: "1", MEM_PORT_USER: "alice", MEM_PORT_SEARCH_SCOPE: "project" },
    });
  });

  it("confirms the daemon sees the project", async () => {
    expect((await init(repo)).join("\n")).toContain("sees this project");
  });

  it("changes nothing when the settings file is broken", async () => {
    const broken = await mkdtemp(path.join(tmpdir(), "mem-port-init-broken-"));
    try {
      await mkdir(path.join(broken, ".claude"));
      await writeFile(path.join(broken, ".claude", "settings.local.json"), "{ not json");
      await expect(init(broken)).rejects.toThrow(/not a JSON object/);
      expect(await readdir(broken)).toEqual([".claude"]);
    } finally {
      await rm(broken, { recursive: true, force: true });
    }
  });
});

describe("with authentication on", () => {
  it("never reads the path a client names", async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeRootConnection();
    // Its own data dir: the embedded engine does not reopen one within a process.
    const authDir = path.join(dataDir, "auth");
    server = await startDaemon({
      port: PORT,
      dataDir: authDir,
      auth: { mode: "required", bootstrapAdmin: { username: "root", password: "bootstrap-secret" }, sessionTtlHours: 1 },
    });

    const cp = await getStoreProvider(resolveConfig({ dataDir: authDir })).getControlPlane();
    await cp.createWorkspace(LIB);
    const user = await cp.createUser({ username: "carol" });
    await cp.grantWorkspace(user.id, LIB, "write");
    const key = issueKey();
    await cp.createKey({ ...key, userId: user.id, label: "test" });

    const headers = { authorization: `Bearer ${key.plaintext}`, "library-id": LIB, "project-dir": project };
    expect(await serverInstructions(URL_, headers)).not.toContain("Project memory");
  }, 60_000);
});
