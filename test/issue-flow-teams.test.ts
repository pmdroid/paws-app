import { afterEach, expect, test } from "bun:test";
import { flowFile, issue, issueWorld, type IssueWorld } from "./issue-flow-world";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});
const DEFAULT = flowFile("default").replace(/ #.*/g, "");
const from = (team: string) =>
  DEFAULT.replace("use: paws/issue", `use: paws/issue\n    with: { from: ${team} }`);
const ofTeam = (key: string, name: string) => ({
  brief: { ...issue(key).brief, team: { id: name, name } },
});

/* Why: Two teams share one repository and tell their issues apart with `from`, as the guide says. */
test.each([
  ["right", from("Support")],
  ["broken", from("Support").replace("paws/merge", "paws/merges")],
])("a new file of Support that is %s leaves the issues of Shop alone", async (_, support) => {
  const world = await issueWorld({
    "shop/default.yaml": from("Shop"),
    "support/default.yaml": support,
  });
  worlds.push(world);
  await world.team("shop");
  await world.team("support");
  expect(await world.hand("A-1", ofTeam("A-1", "Shop"))).toEqual({ kind: "started" });
  expect(await world.hand("A-2", ofTeam("A-2", "Billing"))).toEqual({ kind: "started" });
});

test.each(["nobody", "constructor"])(
  "a folder %s without a team takes no issue",
  async (folder) => {
    const world = await issueWorld({ [`${folder}/default.yaml`]: DEFAULT });
    worlds.push(world);
    expect(await world.hand("A-1")).toEqual({ kind: "started" });
    expect(await world.runOf("A-1")).toMatchObject({ workflow: "paws/issue-to-merge" });
  },
);
