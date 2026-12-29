/**
 * The project-aware counterparts of `resolveLibrary`.
 *
 * With no project on the request every function here behaves exactly as the
 * global library alone always has, which is what keeps output unchanged for
 * anyone not using project memory.
 */
import { z } from "zod";
import { isProjectId, parseProjectId } from "../db/project/layout.js";
import { createProjectStore } from "../db/project/store.js";
import type { LibraryStore } from "../interfaces/store.interface.js";
import { combineStores } from "../services/scoped.js";
import type { ServerDeps } from "./buildServer.js";
import type { Extra } from "./format.js";
import { libraryIdOf, resolveLibrary } from "./resolveLibrary.js";

export type WriteScope = "project" | "global";

function projectStore(extra: Extra, deps: ServerDeps, root: string, view: "team" | "own"): LibraryStore {
  return createProjectStore({
    root,
    view,
    author: deps.project?.user,
    libraryId: libraryIdOf(extra),
    embeddings: deps.embeddings,
  });
}

/** What the read tools search, according to `search-scope`. */
export async function resolveForRead(extra: Extra, deps: ServerDeps): Promise<LibraryStore> {
  const { project } = deps;
  if (!project) return resolveLibrary(extra, deps.store);

  const wantsProject = project.scope !== "global";
  // Asking for project records only must never quietly answer with global ones.
  if (project.scope === "project" && !project.root) {
    throw new Error(`search-scope is "project", but project memory is unavailable: ${project.problem}`);
  }

  return combineStores({
    libraryId: libraryIdOf(extra),
    project: wantsProject && project.root ? projectStore(extra, deps, project.root, "team") : undefined,
    global: project.scope === "project" ? undefined : await resolveLibrary(extra, deps.store),
  });
}

/** Where a save goes. Project writes only ever reach the caller's own folder. */
export async function resolveForWrite(extra: Extra, deps: ServerDeps, scope: WriteScope): Promise<LibraryStore> {
  if (scope === "global") return resolveLibrary(extra, deps.store);

  const { project } = deps;
  if (!project?.root) {
    const why = project?.problem ?? "this connection has no project-dir.";
    throw new Error(`Cannot write project memory: ${why} Pass scope "global" to save to your own library instead.`);
  }
  if (!project.user) {
    throw new Error(
      'Cannot write project memory without your handle. Run "mem-port init" in the project, ' +
        'or pass scope "global" to save to your own library instead.'
    );
  }
  return projectStore(extra, deps, project.root, "own");
}

/** The store that holds an existing record, for tools that change one by id. */
export function resolveForRecord(extra: Extra, deps: ServerDeps, id: string): Promise<LibraryStore> {
  return resolveForWrite(extra, deps, isProjectId(id) ? "project" : "global");
}

/** The default when a save does not say. Personal preferences stay out of git. */
export function defaultScope(deps: ServerDeps, memoryType?: string): WriteScope {
  return deps.project && memoryType !== "preference" ? "project" : "global";
}

const scopeShape = (description: string) => ({ scope: z.enum(["project", "global"]).optional().describe(description) });

/** The `scope` argument, offered only on a connection that has a project. */
export function scopeArg(deps: ServerDeps, what: string, fallback: string): ReturnType<typeof scopeShape> {
  if (!deps.project) return {} as ReturnType<typeof scopeShape>;
  return scopeShape(
    `"project" writes ${what} to this project's .mem-port/ folder, which is committed to git and read by teammates, ` +
      `so it must hold no secrets or personal information. "global" writes to your private library. ${fallback}`
  );
}

/** Where a result came from. Adds nothing when there is no project, so output is unchanged. */
export function originFields(deps: ServerDeps, id: string): { origin?: WriteScope; author?: string } {
  if (!deps.project) return {};
  const key = parseProjectId(id);
  return key ? { origin: "project", author: key.author } : { origin: "global" };
}

/** The same, as a short caption for the rendered cards. */
export function originLabel(deps: ServerDeps, id: string): string | undefined {
  const { origin, author } = originFields(deps, id);
  return origin === "project" ? `project · ${author}` : origin;
}
