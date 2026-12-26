import { expect, test } from "bun:test";
import { loadRuntime } from "../src/config";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  listOutbox,
  syncSteps,
} from "../src/db";
import { createGitHubIntegration } from "../src/index";
import { cacheLinearMemberships } from "../src/linear";
import { FakeGitHubIntegration, GitHubInstallationCheck, notTeamMemberDenial } from "../src/loop";
import { notInstalled } from "./github-host";
import { tempStore } from "./pglite";

const DNS = "getaddrinfo ENOTFOUND api.github.com";

async function scene() {
  const { db, close } = await tempStore();
  const env = { GITHUB_AUTH: "app" };
  const linear = { reads: 0, teamIds: ["team"] };
  const github = { mode: "ok" as "ok" | "dns", calls: 0 };
  const clock = { now: 1_000 };
  const members = cacheLinearMemberships(
    {
      installation: async () => ({ id: "org", name: "Org" }),
      async member(organizationId, userId) {
        linear.reads += 1;
        return {
          organizationId,
          userId,
          active: true,
          guest: false,
          admin: false,
          teamIds: [...linear.teamIds],
        };
      },
    },
    () => clock.now,
  );
  const host = createGitHubIntegration({
    runtime: loadRuntime(env),
    installed: notInstalled,
    repositoryForItem: async () => ({
      owner: "acme",
      repo: "widgets",
      remoteUrl: "https://github.com/acme/widgets.git",
    }),
    integrationIdentity: () => syncSteps(() => "member:acme/widgets"),
    authorizeItem: async (_item, signal, _repository, { fresh }) => {
      const identity = await members.member("org", "person", signal, { fresh });
      return identity.teamIds.includes("team") ? true : notTeamMemberDenial("Team");
    },
  });
  host.check = async () => {
    github.calls += 1;
    if (github.mode === "dns") throw new TypeError(DNS);
    return true;
  };
  host.unavailableRetryMs = [0];
  const auth = new GitHubInstallationCheck(db, host, () => clock.now);
  await insertQueuedItem(db, { id: "task", sessionKey: "session", title: "task" });
  await beginImplementRun(db, "task", clock.now);
  const item = async () => (await getWorkItem(db, "task"))!;
  return {
    db,
    auth,
    host,
    linear,
    github,
    clock,
    item,
    async mergeQueue() {
      await applyWorkItemEvent(db, "task", "closeout_accepted");
      expect((await item()).state).toBe("merge_queue");
    },
    async close() {
      auth.close();
      await close();
    },
  };
}

test("a fresh merge check reads the member uncached and denies a lost team within fifteen minutes", async () => {
  const s = await scene();
  try {
    expect(await s.auth.ensure(await s.item(), "initial", new AbortController().signal)).toBe(true);
    expect(s.linear.reads).toBe(1);
    await s.mergeQueue();
    s.linear.teamIds = [];
    s.clock.now += 5 * 60_000;
    expect(
      await s.auth.ensure(await s.item(), "publication", new AbortController().signal, {
        fresh: true,
      }),
    ).toBe(false);
    expect(s.linear.reads).toBe(2);
    expect((await s.item()).state).toBe("cancelled");
  } finally {
    await s.close();
  }
});

test("a fresh read that still allows the member refreshes the cached member", async () => {
  const s = await scene();
  try {
    const signal = new AbortController().signal;
    expect(await s.auth.ensure(await s.item(), "initial", signal)).toBe(true);
    s.clock.now += 10 * 60_000;
    expect(await s.auth.ensure(await s.item(), "publication", signal, { fresh: true })).toBe(true);
    expect(s.linear.reads).toBe(2);
    s.clock.now += 10 * 60_000;
    await s.auth.invalidate();
    expect(await s.auth.ensure(await s.item(), "initial", signal)).toBe(true);
    expect(s.linear.reads).toBe(2);
  } finally {
    await s.close();
  }
});

test("a transient error on a fresh merge check right after a ready result holds the merge without cancelling", async () => {
  const s = await scene();
  try {
    expect(await s.auth.ensure(await s.item(), "initial", new AbortController().signal)).toBe(true);
    await s.mergeQueue();
    const before = await s.item();
    const outbox = (await listOutbox(s.db)).length;
    s.github.mode = "dns";
    s.github.calls = 0;
    const attempt = new AbortController();
    const check = s.host.check;
    s.host.check = async (item, signal) => {
      if (s.github.calls >= 4) attempt.abort();
      return check(item, signal);
    };
    expect(await s.auth.ensure(before, "publication", attempt.signal, { fresh: true })).toBe(false);
    expect(s.github.calls).toBeGreaterThan(2);
    const held = await s.item();
    expect(held.state).toBe("merge_queue");
    expect(held.cancelRequested).toBe(false);
    expect(held.version).toBe(before.version);
    expect((await listOutbox(s.db)).length).toBe(outbox);
    s.github.mode = "ok";
    expect(
      await s.auth.ensure(held, "publication", new AbortController().signal, { fresh: true }),
    ).toBe(true);
    expect((await s.item()).state).toBe("merge_queue");
  } finally {
    await s.close();
  }
});

test("a transient error on a non-fresh initial check within ten minutes of a ready result still proceeds", async () => {
  const s = await scene();
  try {
    const signal = new AbortController().signal;
    expect(await s.auth.ensure(await s.item(), "initial", signal)).toBe(true);
    await s.auth.invalidate();
    s.github.mode = "dns";
    s.github.calls = 0;
    s.clock.now += 5 * 60_000;
    expect(await s.auth.ensure(await s.item(), "initial", signal)).toBe(true);
    expect(s.github.calls).toBeGreaterThan(0);
    expect((await s.item()).state).toBe("running");
  } finally {
    await s.close();
  }
});

test("ensure passes its own fresh to the member read", async () => {
  const { db, close } = await tempStore();
  const integration = new FakeGitHubIntegration();
  const auth = new GitHubInstallationCheck(db, integration, () => 1_000);
  try {
    await insertQueuedItem(db, { id: "task", sessionKey: "session", title: "task" });
    await beginImplementRun(db, "task", 1_000);
    const signal = new AbortController().signal;
    expect(await auth.ensure((await getWorkItem(db, "task"))!, "initial", signal)).toBe(true);
    expect(
      await auth.ensure((await getWorkItem(db, "task"))!, "publication", signal, { fresh: true }),
    ).toBe(true);
    expect(integration.authorizations).toEqual([
      { itemId: "task", fresh: false },
      { itemId: "task", fresh: true },
    ]);
  } finally {
    auth.close();
    await close();
  }
});
