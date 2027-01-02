import { expect } from "bun:test";
import { getWorkItem, JobLoop } from "../src/db";
import { JOB_KIND } from "../src/core";
import type { IssueProviderInstance } from "../src/plugins";
import { workIssueJobHandler } from "../src/tracker-issues";
import { issueWorld } from "./issue-flow-world";
import { press, runsOf, savedWork } from "./native-work-ways";
import { wireSources } from "./wire-sources";

/* Why: Every tracker makes the issue of work that began in Paws, and the work starts from that issue, also when its answer got lost. */
export async function checkNewWorkIssue(
  source: IssueProviderInstance,
  place: string,
  tracker: { at: number; lose(): void; count(): number },
) {
  const world = await issueWorld(null, {
    // oxlint-disable-next-line require-yield
    *newIssues() {
      return true;
    },
  });
  const now = () => world.clock.now();
  world.clock.advance(Math.max(0, tracker.at - now()));
  const wired = await wireSources(world.db, { issueProviders: [source], now });
  try {
    const { definition, instance, provider } = source;
    const found = {
      kind: "place",
      ...{ source: definition.name, label: definition.name, instance, provider },
      place: { id: place, name: place },
    } as const;
    const loop = new JobLoop(world.db, world.clock, { workerId: "new-work" });
    loop.register(
      JOB_KIND.workIssue,
      workIssueJobHandler({
        ...{ store: world.db, places: { find: async () => found }, now, wait: async () => {} },
        ...{ provider: wired.intake.provider, read: wired.intake.newIssue },
        workUrl: (itemId) => `https://paws.example.test/issues/${itemId}`,
      }),
    );
    const before = tracker.count();
    const itemId = await savedWork(world, "proposal:new");
    expect((await press(world, itemId)).status).toBe(200);
    tracker.lose();
    while (await loop.tick());
    expect(tracker.count() - before).toBe(1);
    const item = (await getWorkItem(world.db, itemId))!;
    expect(item).toMatchObject({
      ...{ state: "queued", key: item.issue!.key, issueInstance: instance },
      issue: { provider: definition.name },
      brief: { issue: { title: "Sort the list" } },
    });
    expect(item.brief!.issue!.description).toContain("Sort it by colour.");
    expect(await runsOf(world, itemId)).toMatchObject([{ endedAt: null }]);
    return item;
  } finally {
    await wired.intake.stop();
    await world.end();
  }
}
