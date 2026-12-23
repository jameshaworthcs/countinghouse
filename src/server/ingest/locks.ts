// One lock for each key (an import's id, a file's hash), so what is done to one import is done in
// turn while others carry on (docs/INGESTION.md, "Changes at the same time").

export class KeyedLock {
  /** The last holder in line for each key; a key nobody holds is not here. */
  private readonly tails = new Map<string, Promise<void>>();

  /**
   * Runs `fn` while holding every key, first come first served. Keys are taken in order, so two calls
   * that share several never wait for each other. Not re-entrant: `fn` must not ask for them again.
   */
  async run<T>(keys: string | Iterable<string>, fn: () => Promise<T>): Promise<T> {
    const wanted = [...new Set(typeof keys === 'string' ? [keys] : keys)].sort();
    const held: (() => void)[] = [];
    try {
      for (const key of wanted) held.push(await this.acquire(key));
      return await fn();
    } finally {
      for (const release of held.reverse()) release();
    }
  }

  private async acquire(key: string): Promise<() => void> {
    const before = this.tails.get(key);
    let release!: () => void;
    const done = new Promise<void>((resolve) => (release = resolve));
    const tail = before ? before.then(() => done) : done;
    this.tails.set(key, tail);
    await before;
    return () => {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
  }
}
