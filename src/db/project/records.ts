/**
 * The on-disk shape of each record, and its YAML codec.
 *
 * These files are reviewed in pull requests, so they are written for people:
 * multi-line text as block scalars, no ids (the path is the id) and no
 * embeddings. Unknown keys are kept, so an older mem-port editing a record
 * written by a newer one does not silently drop fields.
 */
import { parse, stringify } from "yaml";
import { z } from "zod";
import type { RecordKind } from "./layout.js";

const common = {
  entities: z.array(z.string()).default([]),
  created_at: z.string(),
  updated_at: z.string(),
};

const schemas = {
  memory: z
    .object({
      content: z.string(),
      memory_type: z.string().default("fact"),
      importance: z.number().default(0.5),
      status: z.string().default("active"),
      ...common,
    })
    .passthrough(),
  skill: z
    .object({
      name: z.string(),
      description: z.string(),
      content: z.string(),
      tags: z.array(z.string()).default([]),
      source: z.string().default("manual"),
      status: z.string().default("active"),
      ...common,
    })
    .passthrough(),
  adr: z
    .object({
      number: z.number().int(),
      title: z.string(),
      context: z.string(),
      decision: z.string(),
      consequences: z.string().optional(),
      alternatives: z.string().optional(),
      status: z.string().default("proposed"),
      supersedes: z.string().optional(),
      tags: z.array(z.string()).default([]),
      source: z.string().default("manual"),
      archived: z.boolean().default(false),
      decided_at: z.string(),
      ...common,
    })
    .passthrough(),
};

export type MemoryData = z.infer<(typeof schemas)["memory"]>;
export type SkillData = z.infer<(typeof schemas)["skill"]>;
export type AdrData = z.infer<(typeof schemas)["adr"]>;

export interface DataByKind {
  memory: MemoryData;
  skill: SkillData;
  adr: AdrData;
}

/** Throws on anything that is not a valid record, e.g. a file with merge conflict markers. */
export function decodeRecord<K extends RecordKind>(kind: K, text: string): DataByKind[K] {
  return schemas[kind].parse(parse(text)) as DataByKind[K];
}

export function encodeRecord(data: DataByKind[RecordKind]): string {
  // lineWidth 0: never re-wrap prose, so an edit shows up in the diff as the
  // lines that actually changed.
  return stringify(data, { lineWidth: 0, blockQuote: "literal" });
}
