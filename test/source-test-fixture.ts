type Service = { stop(): Promise<void> };

// Why: A timed-out beforeEach can finish while the next test is using its own store.
export function sourceTestFixture<T extends { close(): Promise<void> }>(open: () => Promise<T>) {
  type Scope = { store?: T; releases: (() => void)[]; running?: Promise<void> };
  let current: Scope | undefined;
  return {
    async start(seed?: (store: T) => Promise<void>): Promise<T | undefined> {
      const scope: Scope = { releases: [] };
      current = scope;
      const store = await open();
      try {
        if (current !== scope) return;
        if (seed) await seed(store);
        if (current !== scope) return;
        scope.store = store;
        return store;
      } finally {
        if (!scope.store) await store.close();
      }
    },
    async run(work: () => Promise<void>) {
      const scope = current;
      if (!scope?.store) throw new Error("Source store is not open");
      scope.running = work();
      await scope.running;
    },
    releaseOnStop(release: () => void) {
      if (current) current.releases.push(release);
      else release();
    },
    async stop(services: readonly (Service | undefined)[]) {
      const scope = current;
      current = undefined;
      if (!scope) return;
      const errors: unknown[] = [];
      try {
        for (const release of scope.releases) release();
        // Why: The test owns the failure. Teardown waits for its final store read before reuse.
        if (scope.running) await Promise.allSettled([scope.running]);
        for (const service of services) {
          try {
            await service?.stop();
          } catch (error) {
            errors.push(error);
          }
        }
      } finally {
        await scope.store?.close();
      }
      if (errors.length) throw new AggregateError(errors, "Could not stop source services");
    },
  };
}
