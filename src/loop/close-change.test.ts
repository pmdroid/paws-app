import { expect, test } from "bun:test";
import { createFakeCodeHost } from "../plugins";
import { closeStoppedChange } from "./close-change";

const COMMENT =
  "Closed because ACME-12 was canceled in Linear. The branch `paws/contract` is kept.";

async function setup() {
  const { plugin, context, connection, remote } = createFakeCodeHost();
  const { changes } = plugin.host(context, connection);
  await changes.open({
    repository: remote.id,
    branch: "paws/contract",
    base: "main",
    title: "T",
    body: "B",
    expectedHead: remote.branches.get("paws/contract")!,
  });
  const input = { changes, repository: remote.id, branch: "paws/contract" };
  const bodies = () => (remote.comments.get(1) ?? []).map(({ body }) => body);
  return { changes, remote, input, bodies };
}

test("a stopped change closes with its comment posted once across retries", async () => {
  const { changes, remote, input, bodies } = await setup();
  let failures = 1;
  const flaky: typeof changes = {
    ...changes,
    close: async (ref) =>
      failures-- > 0
        ? { state: "unavailable", message: "The host didn't answer." }
        : changes.close(ref),
  };
  const stopped = { ...input, changes: flaky, comment: COMMENT };
  await expect(closeStoppedChange(stopped)).rejects.toThrow("The host didn't answer.");
  expect(remote.changes[0]!.state).toBe("open");
  expect(await closeStoppedChange(stopped)).toBe(true);
  expect(await closeStoppedChange(stopped)).toBe(false);
  expect(remote.changes[0]!.state).toBe("closed");
  expect(bodies()).toEqual([`${COMMENT}\n\n<!-- paws:closed:1 -->`]);
});

test("without a comment the change closes with no comment", async () => {
  const { remote, input, bodies } = await setup();
  expect(await closeStoppedChange(input)).toBe(true);
  expect(remote.changes[0]!.state).toBe("closed");
  expect(bodies()).toEqual([]);
});

test("a second open change of the branch, an answer that stays open or a stop closes nothing", async () => {
  const { changes, remote, input } = await setup();
  const [change] = remote.changes;
  remote.changes.push({ ...change!, ref: { ...change!.ref, number: 2 } });
  await expect(closeStoppedChange(input)).rejects.toThrow("identify");
  remote.changes[1] = { ...change!, ref: { ...change!.ref, number: 2 }, state: "merged" };
  const signal = AbortSignal.abort();
  await expect(closeStoppedChange({ ...input, signal })).rejects.toThrow();
  const kept = { ...changes, close: async () => ({ state: "ready", value: change! }) as const };
  await expect(closeStoppedChange({ ...input, changes: kept })).rejects.toThrow("failed");
  expect(remote.changes[0]!.state).toBe("open");
});

test("a change into another base branch stays open", async () => {
  const { remote, input } = await setup();
  remote.changes[0] = {
    ...remote.changes[0]!,
    base: { branch: "release", commit: "f".repeat(40) },
  };
  expect(await closeStoppedChange(input)).toBe(false);
  expect(remote.changes[0]!.state).toBe("open");
});
