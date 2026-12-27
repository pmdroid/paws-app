import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tailscaleAuthKeyPath } from "../src/config";
import { saveSecret } from "../src/credentials";
import { vmProviderCheckSteps } from "../src/db";
import { tailscaleAuthKeyReader } from "../src/provisioning";
import { createFakeTailscale, createTailnetKeys } from "../src/tailnet";
import {
  createVmProviderChecks,
  recordTailnetJoin,
  tailnetSetupKeyCheck,
} from "../src/vm-provider-checks";
import { describePglite, type PgliteTestDb } from "./pglite-fixtures";

const opened: PgliteTestDb[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function setup(connect: () => Promise<PgliteTestDb>) {
  const handle = await connect();
  opened.push(handle);
  const home = mkdtempSync(join(tmpdir(), "paws-tailnet-check-"));
  homes.push(home);
  const tailscale = createFakeTailscale();
  const keys = createTailnetKeys({ read: tailscaleAuthKeyReader(home), fetch: tailscale.fetch });
  const checks = createVmProviderChecks({
    db: handle.db,
    home,
    checks: { tailscale: tailnetSetupKeyCheck(keys) },
    now: () => 5_000,
  });
  const row = () => handle.db.run((q) => vmProviderCheckSteps(q, "tailscale"));
  return { db: handle.db, home, tailscale, checks, row };
}

describePglite((connect) => {
  test("a saved OAuth client gets the setup check; a pasted auth key waits for a join", async () => {
    const { home, tailscale, checks, row } = await setup(connect);
    await saveSecret(tailscaleAuthKeyPath(home), "tskey-auth-kAbCdEf1CNTRL-0123");
    expect(await checks.runVmProviderCheck("tailscale")).toBeNull();
    expect(await row()).toBeNull();
    expect(tailscale.calls).toEqual([]);

    await saveSecret(tailscaleAuthKeyPath(home), tailscale.clientSecret);
    const checked = await checks.runVmProviderCheck("tailscale");
    expect(checked).toMatchObject({ name: "tailscale", state: "working", checkedAt: 5_000 });
    expect(JSON.stringify(checked)).not.toContain(tailscale.clientSecret);
  });

  test("a join keeps the setup check's warnings in view", async () => {
    const { db, home, tailscale, checks, row } = await setup(connect);
    tailscale.magicDNS = false;
    await saveSecret(tailscaleAuthKeyPath(home), tailscale.clientSecret);
    await checks.runVmProviderCheck("tailscale");
    expect((await row())?.state).toBe("limited");
    await recordTailnetJoin(db, { vm: "paws-iv-a", outcome: "joined", at: 9_000 });
    const joined = (await row())!;
    expect(joined.state).toBe("limited");
    expect(joined.facts.map((fact) => fact.name)).toContain("magic_dns");
    expect(joined.facts.filter((fact) => fact.name === "join")).toEqual([
      { name: "join", text: "paws-iv-a joined at 1970-01-01 00:00 UTC", level: "ok" },
    ]);
    await recordTailnetJoin(db, { vm: "paws-iv-b", outcome: "rejected", at: 10_000 });
    const refused = (await row())!;
    expect(refused.state).toBe("rejected");
    expect(refused.facts.filter((fact) => fact.name === "join")).toHaveLength(1);
  });
});
