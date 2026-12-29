/**
 * A contract method that has no meaning for this store.
 *
 * Failing loudly beats returning an empty result, which would read as "there is
 * nothing there".
 */
export function unsupported(operation: string): () => Promise<never> {
  return async () => {
    throw new Error(`${operation} is not supported for project memory`);
  };
}
