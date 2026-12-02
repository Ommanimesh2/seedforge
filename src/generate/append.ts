/**
 * Append every element of `source` to `target` in place.
 *
 * `target.push(...source)` passes each element as a call argument, and V8 caps
 * the argument count (a few hundred thousand), so it throws "Maximum call stack
 * size exceeded" on large arrays, e.g. the 1M+ generated primary keys of a big table.
 */
export function appendAll<T>(target: T[], source: readonly T[]): void {
  for (let i = 0; i < source.length; i++) {
    target.push(source[i])
  }
}
