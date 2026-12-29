import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createProjectStore } from "../src/db/project/store.js";
import { parseProjectId } from "../src/db/project/layout.js";
import type { EmbeddingProvider } from "../src/embeddings/provider.js";
import { resolveProjectContext } from "../src/project/context.js";
import { saveAdr } from "../src/services/adrs.js";
import { saveSkill } from "../src/services/skills.js";

const run = promisify(execFile);

/** Deterministic and instant: these tests are about files, not ranking quality. */
const embeddings: EmbeddingProvider = {
  id: "fake",
  dimensions: 26,
  embed: async (text) => vectorOf(text),
  embedBatch: async (texts) => texts.map(vectorOf),
};

function vectorOf(text: string): number[] {
  const vector = new Array<number>(26).fill(0);
  for (const char of text.toLowerCase()) {
    const index = char.charCodeAt(0) - 97;
    if (index >= 0 && index < 26) vector[index]++;
  }
  return vector;
}

let root: string;

async function initRoot(dir: string): Promise<void> {
  await mkdir(path.join(dir, ".mem-port"), { recursive: true });
  await writeFile(path.join(dir, ".mem-port", "config.json"), '{"formatVersion":1}\n');
}

const own = (author: string, dir = root) => createProjectStore({ root: dir, author, view: "own", libraryId: "lib", embeddings });
const team = (author?: string, dir = root) => createProjectStore({ root: dir, author, view: "team", libraryId: "lib", embeddings });

const filesIn = (author: string, kind: string) => readdir(path.join(root, ".mem-port", `${author}-memory`, kind));
const fileOf = (id: string) => {
  const key = parseProjectId(id)!;
  const dir = { memory: "memories", skill: "skills", adr: "adrs" }[key.kind];
  return path.join(root, ".mem-port", `${key.author}-memory`, dir, `${key.stem}.yaml`);
};

const adr = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  context: `context of ${title}`,
  decision: `decision of ${title}`,
  status: "accepted" as const,
  ...extra,
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mem-port-project-"));
  await initRoot(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("project records", () => {
  it("writes readable YAML into the author's own folder", async () => {
    const id = await own("alice").memories.create({ content: "Line one.\nLine two." });
    await own("alice").graph.addMentions(id, await own("alice").entities.resolveRefs(["checkout", "checkout"]));

    expect(id).toMatch(/^project:alice:memory:line-one-line-two-[0-9a-f]{8}$/);
    const text = await readFile(fileOf(id), "utf-8");
    expect(text).toContain("content: |-\n  Line one.\n  Line two.\n");
    expect(text).toContain("entities:\n  - checkout\n");
    expect(text).not.toContain("embedding");

    const [hit] = await team().memories.search(vectorOf("Line one. Line two."), { status: "active", limit: 5 });
    expect(hit).toMatchObject({ id, content: "Line one.\nLine two.", memory_type: "fact" });
    expect((await team().entities.detail({ name: "checkout" }))?.mentioning_memories).toEqual([
      { id, content: "Line one.\nLine two." },
    ]);
  });

  it("lets a teammate read but not change a record", async () => {
    const id = await own("alice").memories.create({ content: "alice's note" });
    const before = await readFile(fileOf(id), "utf-8");

    expect(await team("bob").memories.search(vectorOf("note"), { limit: 5 })).toHaveLength(1);
    await expect(own("bob").memories.archive(id)).rejects.toThrow(/belongs to alice/);
    await expect(own("bob").memories.remove(id)).rejects.toThrow(/belongs to alice/);
    await expect(team("alice").memories.archive(id)).rejects.toThrow(/read-only/);
    expect(await readFile(fileOf(id), "utf-8")).toBe(before);
  });

  it("keeps one skill per name per author, preferring the caller's", async () => {
    const skill = { name: "deploy", description: "when deploying", content: "v1" };
    const alice = await saveSkill(own("alice"), embeddings, skill);
    const bob = await saveSkill(own("bob"), embeddings, { ...skill, content: "bob's way" });
    const revised = await saveSkill(own("alice"), embeddings, { ...skill, content: "v2" });

    expect(bob.created).toBe(true);
    expect(revised).toMatchObject({ id: alice.id, created: false, archivedVersionId: undefined });
    expect(await filesIn("alice", "skills")).toHaveLength(1);
    expect((await team("alice").skills.findByName("deploy"))[0].id).toBe(alice.id);
    expect((await team("bob").skills.findByName("deploy"))[0].id).toBe(bob.id);
    expect((await team().skills.getById(alice.id))?.content).toBe("v2");
  });

  it("supersedes a teammate's decision without touching their file", async () => {
    const first = await saveAdr(own("alice"), embeddings, adr("use rest"));
    const before = await readFile(fileOf(first.id), "utf-8");

    const second = await saveAdr(own("bob"), embeddings, adr("use grpc", { supersedes: "ADR-0001" }));

    expect(second).toMatchObject({ number: 2, supersededId: first.id });
    expect(await readFile(fileOf(first.id), "utf-8")).toBe(before);
    expect(await team().adrs.getDetail({ id: first.id })).toMatchObject({
      status: "superseded",
      superseded_by: [{ id: second.id, number: 2, title: "use grpc" }],
    });
    expect(await team().adrs.getDetail({ number: 2 })).toMatchObject({ supersedes: { id: first.id, status: "superseded" } });
    expect(await team().adrs.list({ status: "accepted", limit: 10 })).toHaveLength(1);
  });

  it("names both records when two branches used the same ADR number", async () => {
    const a = await own("alice").adrs.create({ number: 1, title: "a", context: "c", decision: "d" });
    const b = await own("bob").adrs.create({ number: 1, title: "b", context: "c", decision: "d" });

    await expect(team().adrs.getDetail({ number: 1 })).rejects.toThrow(new RegExp(`${a}, ${b}`));
    expect((await team().adrs.getDetail({ id: b }))?.title).toBe("b");
  });

  it("does not unlink anything when asked to delete a teammate's ADR", async () => {
    const first = await saveAdr(own("alice"), embeddings, adr("original"));
    await saveAdr(own("bob"), embeddings, adr("replacement", { supersedes: first.id }));

    // The order forget_adr uses for a hard delete.
    await own("bob").adrs.clearSupersedesPointingAt(first.id);
    await expect(own("bob").adrs.remove(first.id)).rejects.toThrow(/belongs to alice/);
    expect((await team().adrs.getDetail({ id: first.id }))?.status).toBe("superseded");
  });

  it("skips a damaged file and never overwrites it", async () => {
    const id = await own("alice").memories.create({ content: "fine" });
    const bad = "<<<<<<< HEAD\ncontent: a\n=======\ncontent: b\n>>>>>>> other\n";
    await writeFile(fileOf(id), bad);
    await own("alice").memories.create({ content: "also fine" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await team().memories.search(vectorOf("fine"), { limit: 5 })).toHaveLength(1);
    await expect(own("alice").memories.archive(id)).rejects.toThrow();
    expect(await readFile(fileOf(id), "utf-8")).toBe(bad);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(id));
  });
});

describe("untrusted project contents", () => {
  it("rejects ids that are not plain record names", async () => {
    for (const id of [
      "project:alice:memory:../../../etc/passwd",
      "project:..:memory:x",
      "project:alice:notes:x",
      "project:alice:memory:x:y",
      "memory:abc",
    ]) {
      expect(parseProjectId(id), id).toBeNull();
      await expect(own("alice").memories.remove(id)).rejects.toThrow(/not a project/);
    }
  });

  it("neither reads nor writes through symlinks", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "mem-port-outside-"));
    try {
      await writeFile(path.join(outside, "secret.yaml"), "content: secret\ncreated_at: x\nupdated_at: x\n");
      await mkdir(path.join(root, ".mem-port", "mallory-memory"), { recursive: true });
      await symlink(outside, path.join(root, ".mem-port", "mallory-memory", "memories"));
      const mine = await own("alice").memories.create({ content: "mine" });
      await symlink(path.join(outside, "secret.yaml"), path.join(path.dirname(fileOf(mine)), "linked.yaml"));

      const found = await team().memories.search(vectorOf("secret"), { limit: 10 });
      expect(found.map((row) => row.content)).toEqual(["mine"]);
      await expect(own("mallory").memories.create({ content: "escape" })).rejects.toThrow(/not a real directory/);
      expect(await readdir(outside)).toEqual(["secret.yaml"]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("working on separate branches", () => {
  it("merges two people's records without conflicts", async () => {
    const git = (...args: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
    const commit = async (message: string) => {
      await git("add", "-A");
      await git("commit", "-q", "-m", message);
    };
    await git("init", "-q", "-b", "main");
    const shared = await saveAdr(own("alice"), embeddings, adr("base decision"));
    await commit("base");

    await git("checkout", "-q", "-b", "bobs-work");
    await saveAdr(own("bob"), embeddings, adr("bob replaces it", { supersedes: shared.id }));
    await own("bob").memories.create({ content: "from bob" });
    await commit("bob");

    await git("checkout", "-q", "main");
    await own("alice").memories.create({ content: "from alice" });
    await own("alice").adrs.update(shared.id, { tags: ["edited"] });
    await commit("alice");

    await expect(git("merge", "--no-edit", "bobs-work")).resolves.toBeDefined();
    expect(await team().memories.search(vectorOf("from"), { limit: 10 })).toHaveLength(2);
    expect((await team().adrs.getDetail({ id: shared.id }))?.status).toBe("superseded");
  });
});

describe("matching a request to a project", () => {
  const settings = async (env: Record<string, string>) => {
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.local.json"), JSON.stringify({ env }));
  };

  it("is off without a project-dir header", async () => {
    expect(await resolveProjectContext({ "library-id": "x" })).toBeUndefined();
    expect(await resolveProjectContext({ "project-dir": "" })).toBeUndefined();
  });

  it("takes handle and scope from settings.local.json, with headers winning", async () => {
    await settings({ MEM_PORT_USER: "alice", MEM_PORT_SEARCH_SCOPE: "project" });

    expect(await resolveProjectContext({ "project-dir": root })).toEqual({ scope: "project", root, user: "alice" });
    expect(await resolveProjectContext({ "project-dir": root, "project-user": "bob", "search-scope": "global" })).toEqual({
      scope: "global",
      root,
      user: "bob",
    });
  });

  it("narrows an unrecognised scope and drops an unusable handle", async () => {
    await settings({ MEM_PORT_USER: "../etc", MEM_PORT_SEARCH_SCOPE: "gloabl" });
    expect(await resolveProjectContext({ "project-dir": root })).toEqual({ scope: "project", root, user: undefined });
  });

  it("decodes an encoded path", async () => {
    const odd = path.join(root, "projét 100%");
    await initRoot(odd);
    expect((await resolveProjectContext({ "project-dir": encodeURI(odd) }))?.root).toBe(odd);
  });

  it("says why a directory cannot be used", async () => {
    expect((await resolveProjectContext({ "project-dir": "relative/dir" }))?.problem).toMatch(/absolute/);
    await writeFile(path.join(root, ".mem-port", "config.json"), '{"formatVersion":2}');
    expect((await resolveProjectContext({ "project-dir": root }))?.problem).toMatch(/format version 2/);
    await rm(path.join(root, ".mem-port"), { recursive: true });
    expect((await resolveProjectContext({ "project-dir": root }))?.problem).toMatch(/mem-port init/);
  });
});
