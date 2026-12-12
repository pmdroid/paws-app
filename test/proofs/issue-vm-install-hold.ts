import { boatTokenPath } from "../../src/config";
import { writeSecretFile } from "../../src/credentials";
import { getWorkItem, listItemHolds, noteRunnerSeenSteps, type Db, type Q } from "../../src/db";
import {
  createIssueVmDrivers,
  createIssueVmSweep,
  issueVmPlacementSteps,
  type IssueVmDrivers,
} from "../../src/issue-vm";
import {
  createFakeBoat,
  createFakeBootstrap,
  createFakeExeDev,
  createFakeInstaBox,
  type FakeBootstrap,
} from "../../src/provisioning";
import { findOpenQuestion } from "../../src/questions";
import { itemOwnerScopeSteps } from "../../src/runner-placement";
import { REPOSITORY, workspaceWithRunners } from "../runner-slot-fixture";
import { seedSettings } from "../saved-settings";
import type { Proof } from "./harness";

const ITEM = "held-item";
const SESSION = `session-${ITEM}`;
const boat = createFakeBoat();
let bootstrap: FakeBootstrap = createFakeBootstrap();
let drivers: IssueVmDrivers = {};

export default {
  covers: [
    "src/issue-vm/{setup-hold,dispatch,lifecycle,replace}.ts",
    "src/intake/startup-pause.ts",
    "src/loop/question-effects.ts",
  ],
  summary:
    "A boat issue VM whose runner install fails is not recreated on later passes or after a restart; the person is asked, and Retry creates exactly one more VM.",
  env: { PAWS_DEFAULT_REVIEWER_AGENT: "claude", PAWS_DEFAULT_REVIEWER_MODEL: "opus" },
  agent: () => [],
  runnerSetup: (db: Db) => {
    drivers = {
      boat: createIssueVmDrivers(db, undefined, {
        exeDev: createFakeExeDev(),
        boat,
        instaBox: createFakeInstaBox(),
        readToken: () => "fake-key",
        bootstrap: async () => bootstrap,
        now: () => Date.now(),
        clock: { now: () => Date.now(), sleep: async () => undefined },
      }).boat!,
    };
    return {
      issueVm: function* (q: Q, itemId: string, now: number, options?: { create?: boolean }) {
        const scope = yield* itemOwnerScopeSteps(q, itemId);
        return scope
          ? yield* issueVmPlacementSteps(q, {
              workspaceId: scope.workspaceId,
              memberUserId: scope.ownerUserId,
              itemId,
              now,
              providers: ["boat"],
              repository: {
                name: REPOSITORY,
                read: () => ({ resources: { cpus: 2, memory_gb: 4 }, packages: [] }),
              },
              create: options?.create,
            })
          : null;
      },
    };
  },
  async run(proof) {
    const store = proof.store;
    const { queue, pair, workspace } = await workspaceWithRunners(store);
    await seedSettings(store, "[issue_vm]\nper_member = 5\n");
    writeSecretFile(boatTokenPath(process.env.PAWS_HOME!), "fake-key");
    bootstrap = createFakeBootstrap({ installLogTail: "E: Unable to locate package libfoo-dev" });
    bootstrap.scriptInstallStatus("failed", 100);
    const creates = () => boat.calls.filter((call) => call.operation === "createVm").length;
    let sweep = createIssueVmSweep(store, { drivers, now: () => Date.now() });
    const pass = async () => {
      await proof.dispatch();
      await sweep();
    };
    await pair("elsewhere", 1, ["acme/other"]);
    await queue(ITEM);
    for (let i = 0; i < 5; i++) await pass();
    proof.expect("five scheduling passes create one boat VM", creates() === 1, creates());
    const blockers = (await listItemHolds(store))[0]?.blockers ?? [];
    proof.expect(
      "the hold names the failed runner install and how to continue",
      blockers.some((line) =>
        line.startsWith("Paused: the runner install failed on 1 issue VM (The runner install on"),
      ),
      blockers,
    );
    await proof.waitFor(
      "Paws asks about the failed install",
      async () => (await findOpenQuestion(store, SESSION)) !== null,
    );
    const question = await findOpenQuestion(store, SESSION);
    proof.expect(
      "the question explains the install failure and offers Retry",
      !!question?.body.includes("can't start: the runner install failed on 1 issue VM") &&
        JSON.stringify(question.options).includes("Retry"),
      question,
    );

    sweep = createIssueVmSweep(store, { drivers, now: () => Date.now() });
    for (let i = 0; i < 3; i++) await pass();
    proof.expect("a new sweep after a restart creates no VM", creates() === 1, creates());

    bootstrap = createFakeBootstrap({
      async enroll(name) {
        const runnerId = await pair(name, 1, [REPOSITORY]);
        await store.run((q) => noteRunnerSeenSteps(q, runnerId, Date.now()));
        return { runnerId, workspaceId: workspace.id };
      },
    });
    await proof.answerInLinear(
      "Retry",
      {
        issueId: `lin-item-${ITEM}`,
        identifier: ITEM,
        sessionId: SESSION,
      },
      "owner",
    );
    await proof.waitFor(
      "the Retry answer closes the question",
      async () => (await findOpenQuestion(store, SESSION)) === null,
    );
    for (let i = 0; i < 4; i++) await pass();
    proof.expect("Retry creates exactly one more VM", creates() === 2, creates());
    const item = await getWorkItem(store, ITEM);
    proof.expect(
      "the item is no longer held by its VM setup",
      !(await listItemHolds(store)).some((hold) =>
        hold.blockers.some((line) => line.startsWith("Paused:")),
      ),
      { state: item?.state, holds: await listItemHolds(store) },
    );
  },
} satisfies Proof;
