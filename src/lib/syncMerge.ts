// Three-way merge for cloud sync: used when this device has unsynced edits and the cloud copy has also
// changed, so that neither side's work is silently thrown away. `base` is what this device started from;
// pass an empty base when that is unknown (nothing is then treated as deleted).

type ById = { id: string };

/** Records added or changed here win, records deleted here stay deleted, everything else follows the cloud. */
export function mergeById<T extends ById>(base: T[], ours: T[], theirs: T[]): T[] {
  const baseById = new Map(base.map((x) => [x.id, x]));
  const ourById = new Map(ours.map((x) => [x.id, x]));
  const theirIds = new Set(theirs.map((x) => x.id));
  const changedHere = (x: T) => baseById.get(x.id) !== x;
  const added = ours.filter((x) => !theirIds.has(x.id) && changedHere(x));
  const merged = theirs.flatMap((t) => {
    const mine = ourById.get(t.id);
    if (!mine) return baseById.has(t.id) ? [] : [t];
    return [changedHere(mine) ? mine : t];
  });
  return [...added, ...merged];
}

export function mergeList(base: string[], ours: string[], theirs: string[]): string[] {
  const removed = new Set(base.filter((x) => !ours.includes(x)));
  const added = ours.filter((x) => !base.includes(x) && !theirs.includes(x));
  return [...theirs.filter((x) => !removed.has(x)), ...added];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A setting changed here since `base` wins; otherwise the cloud value is kept. */
export function mergeSettings<T extends object>(base: Partial<T>, ours: Partial<T>, theirs: Partial<T>): Partial<T> {
  const out: Partial<T> = { ...theirs };
  for (const key of Object.keys(ours) as (keyof T)[]) {
    const changed = key in base && !same(base[key], ours[key]);
    if (changed || !(key in theirs)) out[key] = ours[key];
  }
  return out;
}
