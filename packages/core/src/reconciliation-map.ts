/** A reconciliation sees its own writes and leaves the ledger index untouched. */
export class ReconciliationMap<V> {
  private readonly base: ReadonlyMap<string, V>;
  private readonly writes = new Map<string, V>();
  private readonly removed = new Set<string>();

  constructor(base: ReadonlyMap<string, V>) {
    this.base = base;
  }

  get(key: string): V | undefined {
    if (this.writes.has(key)) return this.writes.get(key);
    return this.removed.has(key) ? undefined : this.base.get(key);
  }

  set(key: string, value: V): void {
    this.writes.set(key, value);
  }

  delete(key: string): void {
    this.writes.delete(key);
    this.removed.add(key);
  }

  *entries(): IterableIterator<[string, V]> {
    for (const [key, value] of this.base) {
      if (!this.removed.has(key)) {
        yield [key, this.writes.has(key) ? this.writes.get(key)! : value];
      }
    }
    // A deleted and reinserted key moves to the end, as it does in a Map.
    for (const entry of this.writes) {
      if (this.removed.has(entry[0]) || !this.base.has(entry[0])) yield entry;
    }
  }
}
