/**
 * Passes over thread lists that hold thousands of rows and are read again for
 * every update, so they must not build a joined string per row.
 *
 * @module threadRows
 */

/** A set of (machine, id) pairs. */
export class HostIds {
  private readonly byHost = new Map<string, Set<string>>();

  add(environmentId: string, id: string): this {
    const ids = this.byHost.get(environmentId);
    if (ids) ids.add(id);
    else this.byHost.set(environmentId, new Set([id]));
    return this;
  }

  has(environmentId: string, id: string): boolean {
    return this.byHost.get(environmentId)?.has(id) === true;
  }

  get empty(): boolean {
    return this.byHost.size === 0;
  }
}

/** True when `same` finds no difference between the rows of both lists, place by place. */
export function sameInOrder<T>(
  kept: readonly T[],
  next: readonly T[],
  same: (kept: T, next: T) => boolean,
): boolean {
  if (kept.length !== next.length) return false;
  for (let index = 0; index < next.length; index += 1)
    if (kept[index] !== next[index] && !same(kept[index]!, next[index]!)) return false;
  return true;
}

/**
 * True when both lists hold the same threads and `same` finds no difference in
 * any of them, whatever their order. Rows mostly keep their place, so a list is
 * read in step and indexed only from the first row that moved.
 */
export function sameThreadRows<T extends { readonly id: string; readonly environmentId: string }>(
  kept: readonly T[],
  next: readonly T[],
  same: (kept: T, next: T) => boolean,
): boolean {
  if (kept.length !== next.length) return false;
  for (let index = 0; index < next.length; index += 1) {
    const before = kept[index]!;
    const after = next[index]!;
    if (before === after) continue;
    if (before.id === after.id && before.environmentId === after.environmentId) {
      if (!same(before, after)) return false;
      continue;
    }
    const keyOf = (row: T) => `${row.environmentId}:${row.id}`;
    const rest = new Map(kept.slice(index).map((row) => [keyOf(row), row]));
    return next.slice(index).every((row) => {
      const moved = rest.get(keyOf(row));
      return moved !== undefined && (moved === row || same(moved, row));
    });
  }
  return true;
}
