import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Lightweight per-key async lock with re-entrancy support.
 *
 * Ensures that concurrent operations targeting the same key are serialized,
 * while allowing re-entrant acquisitions from within the same asynchronous
 * execution context to avoid self-deadlocks (e.g. diff route invoking addHistoryEntry).
 *
 * Re-entrancy is ancestry-aware: an awaited nested acquisition (all currently
 * active branches for the key are its own ancestors) runs immediately, but a
 * concurrently spawned descendant branch (e.g. `Promise.all` siblings inside
 * the holder, which inherit the holder's AsyncLocalStorage store) is queued
 * behind the active branch instead of running concurrently with it.
 *
 * @template T
 */
export class SessionLock {
  #locks = new Map();
  #storage = new AsyncLocalStorage();

  /**
   * Run `fn` while holding the lock for `key`. The lock is automatically
   * released when `fn` settles (resolves or rejects).
   * @param {string} key
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async acquire(key, fn) {
    const store = this.#storage.getStore();
    const ctx = store?.get(key);
    if (ctx) {
      const allActiveAreAncestors = [...ctx.record.active].every((token) => ctx.chain.has(token));
      if (allActiveAreAncestors) {
        return /** @type {Promise<T>} */ (this.#runNested(key, ctx, fn));
      }
      const run = ctx.record.tail.then(() => this.#runNested(key, ctx, fn));
      ctx.record.tail = run.catch(() => {});
      return /** @type {Promise<T>} */ (run);
    }

    const promise = this.#locks.get(key) || Promise.resolve();
    let resolveLock = () => {};
    const nextPromise = new Promise((resolve) => {
      resolveLock = /** @type {any} */ (resolve);
    });
    this.#locks.set(key, nextPromise);

    try {
      await promise;
      const record = { active: new Set(), tail: Promise.resolve() };
      const token = {};
      record.active.add(token);
      const nextStore = new Map(store ? [...store] : []);
      nextStore.set(key, { record, chain: new Set([token]) });
      try {
        return await this.#storage.run(nextStore, () => fn());
      } finally {
        record.active.delete(token);
        // Detached async work created inside fn (timers, etc.) inherits this
        // exact Map object; removing the key mirrors the previous
        // shared-Set semantics so stale contexts acquire fresh next time.
        nextStore.delete(key);
      }
    } finally {
      resolveLock();
      if (this.#locks.get(key) === nextPromise) {
        this.#locks.delete(key);
      }
    }
  }

  /**
   * Execute a re-entrant acquisition: register this branch as active, run
   * `fn` with an extended ancestry chain, and track it as the record tail so
   * later concurrent siblings queue behind it.
   * @param {string} key
   * @param {{ record: { active: Set<object>, tail: Promise<unknown> }, chain: Set<object> }} ctx
   * @param {() => Promise<unknown>} fn
   * @returns {Promise<unknown>}
   */
  #runNested(key, ctx, fn) {
    const { record, chain } = ctx;
    const token = {};
    record.active.add(token);
    const parentStore = this.#storage.getStore();
    const nextStore = new Map(parentStore ? [...parentStore] : []);
    nextStore.set(key, { record, chain: new Set([...chain, token]) });
    const runPromise = (async () => {
      try {
        return await this.#storage.run(nextStore, () => fn());
      } finally {
        record.active.delete(token);
        nextStore.delete(key);
      }
    })();
    record.tail = runPromise.catch(() => {});
    return runPromise;
  }

  isLocked(key) {
    return this.#locks.has(key);
  }

  get size() {
    return this.#locks.size;
  }
}
