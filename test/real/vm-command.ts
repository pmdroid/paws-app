import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkTailnetSetup,
  createTailscaleApi,
  tailscaleComputer,
} from "../../packages/plugin-tailscale/src";
import { runNetworkCommand } from "../../src/network";
import { assertPortFree, NETWORK_PORT, openRealPaws } from "./paws";
import { scriptedAgent } from "./scripted-agent";
import type { RealSettings } from "./settings";
import { check, until, type Steps, type Wait } from "./steps";
import { vmAccount } from "./vm-account";
import { vmLife } from "./vm-life";

type Options = {
  settings: RealSettings["vm"];
  agent: boolean;
  steps: Steps;
  say(line: string): void;
  wait: Wait;
};

/* Why: What the test network holds, asked from Tailscale itself. */
export function tailnet(clientSecret: string) {
  const tailscale = createTailscaleApi({ clientSecret });
  return {
    machines: async () => (await tailscale.listDevices()).map(({ hostname }) => hostname),
    async remove(machine: string) {
      for (const { id, hostname } of await tailscale.listDevices())
        if (hostname === machine) await tailscale.deleteDevice(id);
    },
  };
}

export async function vmCommand({ settings, agent, steps, say, wait }: Options) {
  const { step } = steps;
  const account = vmAccount(settings);
  await step(`${account.title} and Tailscale are ready`, () => accountsReady(settings));
  const home = mkdtempSync(join(tmpdir(), "paws-real-"));
  const scripted = agent ? scriptedAgent(account) : null;
  try {
    const paws = await step("A new Paws started and answers in the network", async () => {
      const opened = await openRealPaws({
        home,
        vms: account.plugin,
        tailscaleSecret: settings.PAWS_REAL_TAILSCALE_SECRET,
        plugins: scripted?.plugins,
      });
      await answersInNetwork(wait).catch(async (error) => {
        await opened.stop();
        throw error;
      });
      return opened;
    });
    try {
      await vmLife({
        ...{ store: paws.store, workspaceId: paws.workspaceId, userId: paws.userId },
        ...{ account, steps, say, wait },
        network: tailnet(settings.PAWS_REAL_TAILSCALE_SECRET),
        ...(scripted && {
          whileAwake: (vmId) =>
            step("The scripted agent is installed and answers", () => scripted.answers(vmId, wait)),
        }),
      });
    } finally {
      await paws.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/* Why: Both are free to ask, so a wrong key or a used-up plan stops the run before it costs money. */
export async function accountsReady(settings: RealSettings["vm"]) {
  assertPortFree();
  const account = vmAccount(settings);
  await account.assertTestAccount();
  await account.assertCanStart();
  const api = createTailscaleApi({ clientSecret: settings.PAWS_REAL_TAILSCALE_SECRET });
  const { facts } = await checkTailnetSetup(api);
  const problems = facts.filter(({ level }) => level === "error").map(({ text }) => text);
  check(problems.length === 0, `Tailscale: ${problems.join(" ")}`);
  const computer = await tailscaleComputer({ run: runNetworkCommand });
  check(computer.ok, computer.ok ? "" : computer.message);
}

export async function answersAsPaws(response: Response): Promise<boolean> {
  const body: unknown = await response.json().catch(() => null);
  return typeof body === "object" && body !== null && "service" in body && body.service === "paws";
}

/* Why: A VM that can't reach Paws costs money until the run gives up, so this is asked first. */
export async function answersInNetwork(wait: Wait) {
  const computer = await tailscaleComputer({ run: runNetworkCommand });
  check(computer.ok, computer.ok ? "" : computer.message);
  const url = `http://${computer.name}:${NETWORK_PORT}/health`;
  await until(
    `An answer at ${url}`,
    () => fetch(url, { signal: AbortSignal.timeout(5_000) }).then(answersAsPaws, () => false),
    { withinMs: 60_000, wait },
  );
}
