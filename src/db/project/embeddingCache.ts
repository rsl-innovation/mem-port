/**
 * Vectors for project records, which are not stored in the files.
 *
 * Keyed by a hash of the embedded text, so an edited record is re-embedded and
 * an unchanged one is not, across requests and across projects.
 */
import { hashContent } from "../../port/contentHash.js";
import type { EmbeddingProvider } from "../../embeddings/provider.js";
import type { Vector } from "../../interfaces/common.interface.js";

const MAX_ENTRIES = 5000;
const cache = new Map<string, Vector>();

export async function embedAll(embeddings: EmbeddingProvider, texts: string[]): Promise<Vector[]> {
  const keys = texts.map((value) => `${embeddings.id}:${hashContent(value)}`);
  const missing = keys.map((key, index) => ({ key, index })).filter(({ key }) => !cache.has(key));
  const computed = await embeddings.embedBatch(missing.map(({ index }) => texts[index]));
  const fresh = new Map(missing.map(({ key }, index) => [key, computed[index]]));

  const result = keys.map((key) => fresh.get(key) ?? cache.get(key)!);
  for (const [key, vector] of fresh) {
    cache.set(key, vector);
    // Insertion-ordered, so the first key is the oldest.
    if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  }
  return result;
}

export function cosine(a: Vector, b: Vector): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA && normB ? dot / Math.sqrt(normA * normB) : 0;
}
