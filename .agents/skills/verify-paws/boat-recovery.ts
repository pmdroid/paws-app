import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { BOAT_ENDPOINT, createBoat } from "../../../packages/plugin-boat/src/plugin";

const sandbox = z.object({
  id: z.string().regex(/^bx_[a-zA-Z0-9]+$/),
  name: z.string(),
  labels: z.record(z.string(), z.string()),
});

export async function recoverBoat(
  evidence: string,
  label: string,
  key: string,
  request = globalThis.fetch,
) {
  const file = Bun.file(join(evidence, "boat.json"));
  if (!(await file.exists())) return;
  const receipt = z
    .object({
      name: z.string(),
      sandbox: z.string(),
      label: z.string().regex(/^[a-f0-9]{32}$/),
      stages: z.array(z.string()),
    })
    .parse(await file.json());
  if (!receipt.name || receipt.stages.includes("cleanup verified")) return;
  const { name } = receipt;
  assert(label === receipt.label && /^paws-[a-z0-9]{26}$/.test(name), "Unexpected Boat receipt");
  const headers = { Authorization: "Bearer " + key, "X-Boat-Org": "personal" };
  const get = (path: string) =>
    request(BOAT_ENDPOINT + path, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  const owned = (item: z.infer<typeof sandbox>) => {
    assert(
      item.name === name &&
        item.labels["paws-proof"] === label &&
        (!receipt.sandbox || receipt.sandbox === item.id),
      "Boat ownership changed",
    );
    return item.id;
  };
  const find = async () => {
    const res = await get("/sandboxes?limit=2&name=" + name);
    assert(res.ok, "Boat inventory unavailable");
    const list = z
      .object({
        sandboxes: z.array(sandbox).max(1),
        pageInfo: z.object({ hasMore: z.literal(false) }),
      })
      .parse(await res.json());
    return list.sandboxes[0] && owned(list.sandboxes[0]);
  };
  const found = await find();
  const id = found ?? receipt.sandbox;
  assert(/^bx_[a-zA-Z0-9]+$/.test(id), "Could not confirm whether Boat allocated the sandbox");
  const path = "/sandboxes/" + id;
  if (found) {
    const current = await get(path);
    if (current.status !== 404) {
      assert(current.ok, "Boat readback unavailable");
      assert(owned(z.object({ sandbox }).parse(await current.json()).sandbox) === id);
      const client = createBoat({
        readToken: () => key,
        lookup: (target) => (target === name ? id : null),
        fetch: (url, init) => {
          assert(url === BOAT_ENDPOINT + path && init.method === "DELETE");
          const scoped = new Headers(init.headers);
          scoped.set("X-Boat-Org", "personal");
          return request(url, { ...init, headers: scoped, redirect: "error" });
        },
      });
      await client.deleteVm(name);
    }
  }
  const deadline = Date.now() + 45000;
  for (;;) {
    const response = await get(path);
    await response.body?.cancel();
    assert(response.ok || response.status === 404, "Boat deletion readback unavailable");
    if (response.status === 404 && !(await find())) break;
    assert(Date.now() < deadline, "Could not confirm Boat cleanup");
    await wait(1000);
  }
  await Bun.write(
    join(evidence, "recovery.json"),
    JSON.stringify({ sandbox: id, cleanupVerified: true }),
  );
  console.log("Boat recovery verified");
}
