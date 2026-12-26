import { expect, test } from "bun:test";
import { waitFor } from "../../test/wait-for";
import type { HostAnswer, HostConnection, HostRepository } from "../plugins";
import { createInstallationRepositoryCache } from "./github-installation-cache";

type Answer = HostAnswer<readonly HostRepository[]>;
const connection: HostConnection = {
  id: "ws",
  workspaceId: "ws",
  account: null,
  repositories: [],
  generation: 1,
  details: { installationId: "22" },
};
const ready: Answer = {
  state: "ready",
  value: [{ id: "Acme/Widgets", defaultBranch: "main", private: false }],
};
const uninstalled: Answer = { state: "refused", message: "The app isn't installed any more." };

function installation() {
  const state = { answer: ready, calls: 0, now: Date.now() };
  const cache = createInstallationRepositoryCache({
    async read() {
      state.calls += 1;
      return state.answer;
    },
    now: () => state.now,
  });
  return { state, cache };
}

test("an uninstalled installation leaves the cache instead of being polled every sweep", async () => {
  const { state, cache } = installation();
  expect((await cache.list(connection))?.repositories).toEqual([
    { repository: "acme/widgets", private: false },
  ]);
  state.answer = uninstalled;
  state.now += 600_000;
  await cache.sweep();
  const polled = state.calls;
  state.now += 60_000;
  await cache.sweep();
  expect(state.calls).toBe(polled);
  expect(await cache.list(connection)).toBeNull();
});

test("a GitHub outage keeps the cached list and defers refresh until the hold clears", async () => {
  const { state, cache } = installation();
  await cache.list(connection);
  state.answer = { state: "unavailable", message: "GitHub is down." };
  state.now += 600_000;
  await cache.sweep();
  const polled = state.calls;
  await cache.sweep();
  await cache.refresh(connection);
  expect(state.calls).toBe(polled);
  expect((await cache.list(connection))?.repositories).toEqual([
    { repository: "acme/widgets", private: false },
  ]);
  state.now += 5 * 60_000;
  state.answer = ready;
  await cache.sweep();
  expect(state.calls).toBeGreaterThan(polled);
});

test("a load that fails after a newer refresh succeeded leaves the refreshed entry cached", async () => {
  const reads: ((answer: Answer) => void)[] = [];
  const cache = createInstallationRepositoryCache({
    read: () => new Promise<Answer>((resolve) => reads.push(resolve)),
  });
  const first = cache.list(connection);
  await waitFor(() => reads.length === 1);
  const refreshed = cache.refresh(connection);
  await waitFor(() => reads.length === 2);
  reads[1]!({ state: "ready", value: [] });
  await refreshed;
  reads[0]!(uninstalled);
  expect(await first).toBeNull();
  expect((await cache.list(connection))?.repositories).toEqual([]);
  expect(reads).toHaveLength(2);
});
