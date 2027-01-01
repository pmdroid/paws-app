import { expect, test } from "bun:test";
import { createFakeExeDevApi } from "./fake-exe-dev-api";
import { boatVm, fakeBoatAccount, START } from "./real-boat-world";
import { cleanUp } from "./real/clean-up";
import { exeDevAccount, EXE_DEV_TAG } from "./real/exe-dev";
import { realSettings } from "./real/settings";
import type { VmAccount } from "./real/vm-account";

async function run(world: { account: VmAccount }, dry = false) {
  const lines: string[] = [];
  const result = await cleanUp({
    account: world.account,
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

test("a server needs the settings of its own provider alone, and that is Boat unless it says so", () => {
  const boat = { PAWS_REAL_BOAT_KEY: "key", PAWS_REAL_BOAT_ACCOUNT: "user_test" };
  const exeDev = {
    ...{ PAWS_REAL_VM_PROVIDER: "exe-dev", PAWS_REAL_EXE_DEV_KEY: "key" },
    PAWS_REAL_EXE_DEV_ACCOUNT: "paws@example.test",
  };
  expect(realSettings("provider", boat)).toEqual({ ...boat, PAWS_REAL_VM_PROVIDER: "boat" });
  expect(realSettings("provider", exeDev) as object).toEqual(exeDev);
  expect(() => realSettings("provider", { PAWS_REAL_VM_PROVIDER: "exe-dev" })).toThrow(
    "PAWS_REAL_EXE_DEV_KEY is missing, PAWS_REAL_EXE_DEV_ACCOUNT is missing",
  );
  expect(() => realSettings("provider", { ...boat, PAWS_REAL_VM_PROVIDER: "hetzner" })).toThrow(
    "PAWS_REAL_VM_PROVIDER is not boat or exe-dev",
  );
});

/* Why: exe.dev's own answers, with VMs of an age in hours. */
function fakeExeDevAccount(vms: Record<string, { hours?: number; tags?: string[] }>) {
  const api = createFakeExeDevApi();
  for (const [name, { hours, tags = [EXE_DEV_TAG] }] of Object.entries(vms)) {
    api.vms.set(name, "running");
    const at = hours === undefined ? undefined : new Date(START - hours * 60 * 60_000);
    api.listed.set(name, { tags, created_at: at?.toISOString() });
  }
  const settings = {
    ...{ PAWS_REAL_VM_PROVIDER: "exe-dev" as const, PAWS_REAL_EXE_DEV_KEY: "key" },
    PAWS_REAL_EXE_DEV_ACCOUNT: "Paws@example.test",
  };
  return { api, account: exeDevAccount(settings, api.fetch) };
}
const deletes = ({ commands }: { commands: string[] }) =>
  commands.filter((command) => command.startsWith("rm"));

test("on exe.dev the clean-up deletes old VMs and keeps a young and an undated one", async () => {
  const world = fakeExeDevAccount({
    "paws-iv-young": { hours: 2 },
    "paws-iv-old": { hours: 4 },
    "paws-iv-undated": {},
  });
  const { left, failed } = await run(world);
  expect({ left, failed }).toEqual({ left: 1, failed: 1 });
  expect(deletes(world.api)).toEqual(["rm paws-iv-old"]);
});

test("an exe.dev key of another account deletes nothing", async () => {
  const world = fakeExeDevAccount({ "paws-iv-old": { hours: 4 } });
  world.api.account = "pascal@example.test";
  await expect(run(world)).rejects.toThrow("belongs to another account");
  expect(world.api.commands).toEqual(["whoami"]);
});

test.each([
  ["another tag", "paws-iv-work", ["work"]],
  ["no tag", "paws-iv-work", []],
  ["another name", "website", [EXE_DEV_TAG]],
])("an exe.dev key that shows a VM with %s deletes nothing", async (_what, name, tags) => {
  const world = fakeExeDevAccount({ "paws-iv-old": { hours: 4 }, [name]: { hours: 9, tags } });
  await expect(run(world)).rejects.toThrow(`such as ${name}`);
  expect(deletes(world.api)).toEqual([]);
});

test("an exe.dev VM that lost its tag after the list is kept", async () => {
  const world = fakeExeDevAccount({ "paws-iv-old": { hours: 4 } });
  const { vms } = world.account;
  world.account.vms = async () => {
    const listed = await vms();
    world.api.listed.set("paws-iv-old", { ...world.api.listed.get("paws-iv-old"), tags: [] });
    return listed;
  };
  const { failed, lines } = await run(world);
  expect(failed).toBe(1);
  expect(lines[0]).toContain("it changed since exe.dev listed it");
  expect(deletes(world.api)).toEqual([]);
});
