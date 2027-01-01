import { expect, test } from "bun:test";
import { boatVm, fakeBoatAccount, SETTINGS, START } from "./real-boat-world";
import { cleanUp } from "./real/clean-up";
import { realSettings } from "./real/settings";

async function run(world: ReturnType<typeof fakeBoatAccount>, dry = false) {
  const lines: string[] = [];
  const result = await cleanUp({
    boat: world.boat,
    account: SETTINGS.PAWS_REAL_BOAT_ACCOUNT,
    dry,
    say: (line) => lines.push(line),
    now: () => START,
    wait: async () => {},
  });
  return { ...result, lines };
}

test("the clean-up deletes old VMs on every page and leaves a run's young VM", async () => {
  const world = fakeBoatAccount([boatVm("young", 2), boatVm("old1", 4), boatVm("old2", 30)], {
    pageSize: 1,
  });
  const { left, failed, lines } = await run(world);
  expect([...world.held.keys()]).toEqual(["bx_young"]);
  expect({ left, failed }).toEqual({ left: 1, failed: 0 });
  expect(lines).toHaveLength(3);
});

test("a key of another account deletes nothing", async () => {
  const world = fakeBoatAccount([boatVm("old", 4)], { account: "user_pascal" });
  await expect(run(world)).rejects.toThrow("belongs to another account");
  expect(world.requests).toMatchObject([{ method: "GET", path: "/me" }]);
});

test("a dry clean-up only reads", async () => {
  const world = fakeBoatAccount([boatVm("old", 4)]);
  const { left, lines } = await run(world, true);
  expect(left).toBe(1);
  expect(lines[0]).toStartWith("Would delete bx_old");
  expect(world.requests.every(({ method }) => method === "GET")).toBe(true);
  expect(world.held.size).toBe(1);
});

test("a VM that another member created, or without a start time, is kept and reported", async () => {
  const world = fakeBoatAccount([
    boatVm("member", 9, { createdById: "user_member" }),
    boatVm("undated", 9, { createdAt: null }),
  ]);
  expect((await run(world)).failed).toBe(2);
  expect(world.held.size).toBe(2);
});

test("a VM that changed after Boat listed it is kept", async () => {
  const world = fakeBoatAccount([boatVm("old", 4)]);
  world.held.set("bx_old", boatVm("old", 4, { name: "renamed" }));
  const { failed, lines } = await run(world);
  expect(failed).toBe(1);
  expect(lines[0]).toContain("it changed since Boat listed it");
  expect(world.held.size).toBe(1);
});

test("a list that Boat cuts short deletes nothing", async () => {
  const world = fakeBoatAccount([boatVm("old", 4)], { pageInfo: { hasMore: true } });
  await expect(run(world)).rejects.toThrow("may be incomplete");
  expect(world.held.size).toBe(1);
});

test("missing test settings are all named, and no value is shown", () => {
  const read = (env: NodeJS.ProcessEnv) => () => realSettings("vm", env);
  expect(read({ PAWS_REAL_TAILSCALE_SECRET: "private-value" })).toThrow(
    "PAWS_REAL_BOAT_KEY is missing, PAWS_REAL_BOAT_ACCOUNT is missing, PAWS_REAL_TAILSCALE_SECRET is not a Tailscale OAuth client secret",
  );
  expect(read({ PAWS_HOME: "/srv/paws" })).toThrow("Unset PAWS_HOME");
});
