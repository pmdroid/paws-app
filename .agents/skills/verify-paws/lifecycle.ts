import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { join } from "node:path";
import {
  getWorkItem,
  latestItemIssueVmSteps,
  localAcceptanceSteps,
  runnerStandingSteps,
  type Db,
} from "../../../src/db";
import { itemReadiness } from "../../../src/intake";
import {
  createHostIssueVmDriver,
  createIssueVmSweep,
  ISSUE_VM_SWEEP_JOB,
} from "../../../src/issue-vm";
import { createLocalRepositories } from "../../../src/local-repositories";
import { gitIn } from "../../../test/local-folder";
import {
  spaced,
  type addVmHost,
  type openPaws,
} from "../../../test/proofs/fixtures/standalone-paws";
import { waitFor } from "../../../test/wait-for";

type App = Awaited<ReturnType<typeof openPaws>>;
type Host = Awaited<ReturnType<typeof addVmHost>>;

async function retire(app: App, host: Host, itemId: string) {
  const { store } = app.paws;
  const vm = () => store.run((q) => latestItemIssueVmSteps(q, itemId));
  const look = spaced(() => app.look(ISSUE_VM_SWEEP_JOB));
  const asleep = await waitFor(
    async () => {
      const row = await vm();
      if (row?.state === "asleep" && host.idle()) return row;
      await look();
    },
    { timeoutMs: 120000, what: "issue VM sleep", observe: async () => (await vm())?.state },
  );
  assert(asleep?.runnerId && asleep.hostRunnerId);
  const sweep = createIssueVmSweep(store, {
    drivers: { host: createHostIssueVmDriver({ store }) },
    now: () => asleep.stateAt + 3600001,
  });
  try {
    await sweep();
    await sweep();
  } finally {
    await sweep.stop();
  }
  const deleted = await vm();
  assert.equal(deleted?.id, asleep.id);
  assert.equal(deleted?.state, "deleted");
  const runnerId = asleep.runnerId;
  assert((await store.run((q) => runnerStandingSteps(q, runnerId)))?.revokedAt);
  const usage = await store.run((q) => {
    const t = q.t.issueVmAwake;
    return q.all(q.orm.select().from(t).where(eq(t.issueVmId, asleep.id)));
  });
  assert.equal(usage.length, 1);
  assert(usage[0]?.endedAt && usage[0].endedAt >= usage[0].startedAt);
  return {
    id: asleep.id,
    runnerId,
    state: deleted.state,
    runnerRevoked: true,
    intervals: usage.length,
  };
}

const TURNS = ["run", "checks", "review"];

/* Why: The dependent makes the same edit, because accepting the first change adds a branch and leaves the folder's own branch where it was. */
export async function followLocalChange(
  app: App,
  host: Host,
  itemId: string,
  key: string,
  folder: string,
) {
  const next = await app.send("/api/work", {
    clientToken: "dependent",
    title: "Fix integer addition after the first change",
    brief: "Change the subtraction in add.py to an addition.",
    acceptanceCriteria: "",
    repository: folder,
  });
  const dependent: string = next.itemId;
  const item = await getWorkItem(app.paws.store, dependent);
  assert(item);
  const relation = await app.send(
    "/api/work/relations",
    { key: item.key, version: item.version, dependsOn: [key], parentKey: null },
    "PUT",
  );
  assert.equal(relation.readiness, "blocked");
  const work = () =>
    host.ran
      .filter(({ command }) => TURNS.includes(command.type))
      .map(({ vm, command }) => ({
        vm,
        type: command.type,
        itemId: "itemId" in command ? command.itemId : null,
      }));
  const dispatches = () =>
    host.ran.filter(({ command: c }) => c.type === "run" && c.itemId === dependent).length;
  const blocked = async () => {
    assert.equal((await getWorkItem(app.paws.store, itemId))?.deliveredHead, null);
    assert.equal(await itemReadiness(app.paws.store, dependent, "start"), "blocked");
    assert.equal(dispatches(), 0);
  };
  await blocked();
  let first: Awaited<ReturnType<typeof retire>> | undefined;
  return {
    async removeGuest() {
      await blocked();
      first = await retire(app, host, itemId);
      assert.deepEqual(
        work(),
        TURNS.map((type) => ({ vm: first!.id, type, itemId })),
      );
      await blocked();
    },
    async interrupt(home: string, path: string, baseSha: string, headSha: string) {
      const { store } = app.paws;
      const stopped = new Error("Interrupted before local acceptance receipt");
      let saved = false;
      const interrupted: Db = {
        orm: store.orm,
        run: store.run.bind(store),
        async transaction(body) {
          if (saved) throw stopped;
          const result = await store.transaction(body);
          saved = true;
          return result;
        },
      };
      const folders = createLocalRepositories({
        store: interrupted,
        root: join(home, "local-repositories"),
      });
      await assert.rejects(
        folders.accept(app.session, { itemId, baseSha, headSha, newBranch: "addition" }),
        (e) => e === stopped,
      );
      assert.equal(await gitIn(path, "rev-parse", "addition"), headSha);
      assert.equal((await store.run((q) => localAcceptanceSteps(q, itemId)))?.acceptedAt, null);
      await blocked();
    },
    async finish(
      current: () => App,
      restart: () => Promise<void>,
      head: string,
      interrupted: boolean,
    ) {
      assert(first);
      let restarts = 0;
      const reopen = async () => {
        await host.whileIdle(restart);
        restarts++;
      };
      if (interrupted) await reopen();
      const read = () => getWorkItem(current().paws.store, dependent);
      const look = spaced(async () => {
        await current().look("runner.models.refresh");
        await current().look();
        await current().look(ISSUE_VM_SWEEP_JOB);
      });
      await waitFor(
        async () => {
          const state = (await read())?.state;
          if (state === "completed") return true;
          assert(state === "queued" || state === "running" || state === "verifying", String(state));
          await look();
        },
        {
          timeoutMs: 150000,
          what: "one released dependent",
          observe: async () => (await read())?.state,
        },
      );
      const second = await retire(current(), host, dependent);
      const receipt = () => current().paws.store.run((q) => localAcceptanceSteps(q, itemId));
      const accepted = await receipt();
      assert(accepted?.acceptedAt && accepted.headSha === head && accepted.branch === "addition");
      if (!interrupted) await reopen();
      await reopen();
      assert.deepEqual(await receipt(), accepted);
      assert.equal((await getWorkItem(current().paws.store, itemId))?.deliveredHead, head);
      assert.equal((await read())?.state, "completed");
      assert.equal(dispatches(), 1);
      assert.deepEqual(host.started(), [first.id, second.id]);
      assert.deepEqual(host.failures, []);
      assert.deepEqual(work(), [
        ...TURNS.map((type) => ({ vm: first!.id, type, itemId })),
        ...TURNS.map((type) => ({ vm: second.id, type, itemId: dependent })),
      ]);
      return {
        commands: work(),
        interrupted,
        restarts,
        first,
        second,
        dependent,
        dispatches: dispatches(),
        acceptedAt: accepted.acceptedAt,
      };
    },
  };
}
