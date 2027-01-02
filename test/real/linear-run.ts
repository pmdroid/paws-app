import { eq } from "drizzle-orm";
import type { Db } from "../../src/db";
import { TERMINAL_WORK_ITEM_STATES } from "../../src/core";
import { pawsFacts, pawsRecords } from "./facts";
import type { PublicRepository } from "./github";
import type { LinearAccount } from "./linear";
import { check, until, type Steps, type Wait } from "./steps";
import type { VmAccount } from "./vm-account";
import { goneAtProvider, removeVmNow } from "./vm-life";

const MINUTE = 60_000;
/* Why: What the scripted agent writes once a tool of Paws answered it. */
const WRITTEN = "update_plan answered\n";

type LinearRun = {
  store: Db;
  runId: string;
  /* Why: A stand-in for Linear only starts the work, so a run never says what Linear shows. */
  linear: Partial<Pick<LinearAccount, "result" | "remove">> & {
    start(run: Case): Promise<string>;
  };
  github: PublicRepository;
  account: Pick<VmAccount, "title" | "vmName" | "vm" | "vms" | "remove">;
  network: { remove(machine: string): Promise<void> };
  steps: Steps;
  say(line: string): void;
  wait?: Wait;
};
type Case = { title: string; description: string };

/* Why: One issue, from Linear to its merge, with nobody helping. Paws' own records say whether it went
 * through without a second try. Linear, GitHub and the VM provider say whether it really happened.
 */
export async function linearRun(run: LinearRun): Promise<void> {
  const { store, runId, linear, github, steps, say, wait } = run;
  const { step } = steps;
  const file = `runs/${runId}.txt`;
  let itemId: string | undefined;
  let ended = false;
  const issueId = await step("Paws is asked to do the test issue", () =>
    linear.start({ title: `Real test run ${runId}`, description: `case: finished ${runId}` }),
  );
  try {
    itemId = await step("Paws took the issue", () =>
      until("Paws' start on the issue", () => itemOf(issueId), { withinMs: 5 * MINUTE, wait }),
    );
    const id = itemId;
    const records = await step("Paws merged the work", async () => {
      const now = await until("The end of the work", () => end(id), {
        withinMs: 25 * MINUTE,
        wait,
      });
      check(now.item?.state === "merged", `The work ended as ${now.item?.state}.`);
      return now;
    });
    for (const { name, holds, seen } of pawsFacts(records))
      await step(name, async () => check(holds, `Paws recorded ${JSON.stringify(seen)}.`));
    await step("GitHub merged one pull request with that commit and the file", async () => {
      const { branchName, acceptedHead } = records.item!;
      const pulls = await github.pullsOf(branchName!);
      const [pull] = pulls;
      check(pulls.length === 1 && !!pull, `GitHub has ${pulls.length} pull requests for the work.`);
      check(pull.merged_at !== null, `Pull request ${pull.number} isn't merged.`);
      check(pull.head.sha === acceptedHead, "GitHub merged another commit than Paws accepted.");
      check((await github.file(file)) === WRITTEN, `${file} on main isn't what the agent wrote.`);
    });
    const { result } = linear;
    if (result)
      await step("Linear shows the issue as done and one answered session", async () => {
        let seen: unknown;
        await until(
          "Linear's end of the issue and its session",
          async () => {
            const { state, sessions } = await result(issueId);
            seen = { state, sessions };
            return state === "completed" && sessions.length === 1 && sessions[0] === "complete";
          },
          { withinMs: 3 * MINUTE, everyMs: 10_000, wait },
        ).catch((error: Error) => {
          throw new Error(`${error.message} It shows ${JSON.stringify(seen)}.`);
        });
      });
    await vmGone(run, id);
    ended = true;
  } finally {
    // Why: An issue can become work after the run gave up waiting for it.
    itemId ??= (await itemOf(issueId)) ?? undefined;
    if (!ended && itemId) await removeVmNow({ ...run, itemId });
    await linear
      .remove?.(issueId)
      .catch(() => say(`Delete the test issue "Real test run ${runId}" in Linear by hand.`));
  }

  function itemOf(externalId: string) {
    return itemOfIssue(store, externalId);
  }

  // Why: A question or a failure waits for a person, and this run has none.
  async function end(id: string) {
    const records = await pawsRecords(store, id);
    const { item, questions } = records;
    if (questions.length > 0) throw new Error(`Paws asks: ${questions[0]}`);
    if (item?.state === "failed") throw new Error("The work failed.");
    return TERMINAL_WORK_ITEM_STATES.some((state) => state === item?.state) ? records : null;
  }
}

/* Why: Paws itself deletes the VM of finished work. */
export async function vmGone(
  { store, account, steps, wait }: Pick<LinearRun, "store" | "account" | "steps" | "wait">,
  itemId: string,
) {
  await steps.step(`The VM is gone, in Paws and at ${account.title}`, async () => {
    const vms = async () => (await pawsRecords(store, itemId)).vms;
    await until(
      "Paws' delete of the VM",
      async () => (await vms()).every(({ deletedAt }) => deletedAt !== null),
      { withinMs: 10 * MINUTE, wait },
    );
    for (const { providerVmId } of await vms())
      if (providerVmId) await goneAtProvider(account, providerVmId, wait);
  });
}

export function itemOfIssue(store: Db, externalId: string) {
  return store.run(function* (q) {
    const { workItem } = q.t;
    const row = yield* q.one(
      q.orm
        .select({ id: workItem.id })
        .from(workItem)
        .where(eq(workItem.issueExternalId, externalId)),
    );
    return row?.id ?? null;
  });
}
