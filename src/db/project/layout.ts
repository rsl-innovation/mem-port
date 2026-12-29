/**
 * Where project memory lives on disk, and the only code that touches it.
 *
 *   <project>/.mem-port/
 *     config.json
 *     <handle>-memory/{memories,skills,adrs}/<stem>.yaml
 *
 * A project directory usually comes from a git checkout, so nothing in it is
 * trusted: every segment is checked with lstat and a symlink is treated as
 * absent, so a cloned repository cannot point a read or a write somewhere else.
 */
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Id } from "../../interfaces/common.interface.js";

export const MEMORY_DIR = ".mem-port";
export const CONFIG_FILE = "config.json";
export const FORMAT_VERSION = 1;

const AUTHOR_SUFFIX = "-memory";
const HANDLE_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}$/;
const STEM_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;
/** Far above any real record; stops a stray large file being read into memory. */
const MAX_RECORD_BYTES = 1024 * 1024;

export const RECORD_KINDS = ["memory", "skill", "adr"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

const KIND_DIRS: Record<RecordKind, string> = { memory: "memories", skill: "skills", adr: "adrs" };

export interface RecordKey {
  author: string;
  kind: RecordKind;
  stem: string;
}

export function isHandle(value: string): boolean {
  return HANDLE_PATTERN.test(value);
}

/** Any name, e.g. git's user.name, as a folder-safe handle. Empty if nothing survives. */
export function toHandle(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 39)
    .replace(/-+$/, "");
}

/** A new, unused-in-practice file name. Random, so two branches never pick the same one. */
export function newStem(label: string): string {
  const slug = toHandle(label) || "record";
  return `${slug}-${randomBytes(4).toString("hex")}`;
}

export function formatProjectId(key: RecordKey): Id {
  return `project:${key.author}:${key.kind}:${key.stem}`;
}

export function isProjectId(id: string): boolean {
  return id.startsWith("project:");
}

/** Null for anything that is not a well-formed project record id, including path tricks. */
export function parseProjectId(id: string): RecordKey | null {
  const [prefix, author, kind, stem, ...rest] = id.split(":");
  if (prefix !== "project" || rest.length > 0 || !author || !kind || !stem) return null;
  if (!isHandle(author) || !STEM_PATTERN.test(stem)) return null;
  if (!(RECORD_KINDS as readonly string[]).includes(kind)) return null;
  return { author, kind: kind as RecordKind, stem };
}

async function statOf(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function isRealDirectory(target: string): Promise<boolean> {
  return (await statOf(target))?.isDirectory() ?? false;
}

export async function isRealFile(target: string): Promise<boolean> {
  return (await statOf(target))?.isFile() ?? false;
}

/** The folder for one author and kind, or null unless every segment is a real directory. */
async function existingKindDir(root: string, author: string, kind: RecordKind): Promise<string | null> {
  let dir = root;
  for (const segment of [MEMORY_DIR, `${author}${AUTHOR_SUFFIX}`, KIND_DIRS[kind]]) {
    dir = path.join(dir, segment);
    if (!(await isRealDirectory(dir))) return null;
  }
  return dir;
}

/** As above, creating what is missing below `.mem-port/`, which must already exist. */
async function ensureKindDir(root: string, author: string, kind: RecordKind): Promise<string> {
  let dir = path.join(root, MEMORY_DIR);
  if (!(await isRealDirectory(dir))) {
    throw new Error(`${dir} does not exist. Run "mem-port init" in the project first.`);
  }
  for (const segment of [`${author}${AUTHOR_SUFFIX}`, KIND_DIRS[kind]]) {
    dir = path.join(dir, segment);
    await mkdir(dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
    if (!(await isRealDirectory(dir))) {
      throw new Error(`Refusing to write through ${dir}: it is not a real directory`);
    }
  }
  return dir;
}

export async function listAuthors(root: string): Promise<string[]> {
  const base = path.join(root, MEMORY_DIR);
  if (!(await isRealDirectory(base))) return [];
  const entries = await readdir(base, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(AUTHOR_SUFFIX))
    .map((entry) => entry.name.slice(0, -AUTHOR_SUFFIX.length))
    .filter(isHandle)
    .sort();
}

export async function listKeys(root: string, author: string, kind: RecordKind): Promise<RecordKey[]> {
  const dir = await existingKindDir(root, author, kind);
  if (!dir) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".yaml"))
    .map((entry) => entry.name.slice(0, -".yaml".length))
    .filter((stem) => STEM_PATTERN.test(stem))
    .sort()
    .map((stem) => ({ author, kind, stem }));
}

export async function readRecordText(root: string, key: RecordKey): Promise<string | null> {
  const dir = await existingKindDir(root, key.author, key.kind);
  if (!dir) return null;
  const file = path.join(dir, `${key.stem}.yaml`);
  const stats = await statOf(file);
  if (!stats?.isFile()) return null;
  if (stats.size > MAX_RECORD_BYTES) {
    console.error(`mem-port: skipping ${file}: larger than ${MAX_RECORD_BYTES} bytes`);
    return null;
  }
  return readFile(file, "utf-8");
}

/**
 * Write via a temp file and rename, so a reader never sees half a record and a
 * symlink planted at the target is replaced rather than followed.
 */
export async function writeRecordText(root: string, key: RecordKey, text: string): Promise<void> {
  const dir = await ensureKindDir(root, key.author, key.kind);
  const temp = path.join(dir, `.${key.stem}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await writeFile(temp, text, { encoding: "utf-8", flag: "wx" });
    await rename(temp, path.join(dir, `${key.stem}.yaml`));
  } finally {
    await rm(temp, { force: true });
  }
}

export async function removeRecord(root: string, key: RecordKey): Promise<void> {
  const dir = await existingKindDir(root, key.author, key.kind);
  if (!dir) return;
  await rm(path.join(dir, `${key.stem}.yaml`), { force: true });
}
