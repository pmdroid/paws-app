import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linearRun } from "./linear-run";
import { openRealPaws, ownPlugin } from "./paws";
import { scriptedAgent } from "./scripted-agent";
import type { RealSettings } from "./settings";
import { connectStandIn, standInGitHub, standInServices } from "./stand-ins";
import type { Steps, Wait } from "./steps";
import { accountsReady, answersInNetwork, tailnet } from "./vm-command";
import { vmAccount } from "./vm-account";

type Options = {
  settings: RealSettings["vm"];
  steps: Steps;
  say(line: string): void;
  wait: Wait;
};

/* Why: The VM and its network are the real ones, and no person has to connect anything. */
export const standInPaws = (settings: RealSettings["vm"], home: string) => ({
  home,
  vms: vmAccount(settings).plugin,
  tailscaleSecret: settings.PAWS_REAL_TAILSCALE_SECRET,
  plugins: [ownPlugin("github"), ...scriptedAgent(vmAccount(settings)).plugins],
  accounts: ["scripted"],
});

/* Why: Paws' whole way from an issue to its merge on a real VM, with no account but the VM
 * provider's and Tailscale's.
 */
export async function issueCommand({ settings, steps, say, wait }: Options): Promise<void> {
  const { step } = steps;
  const account = vmAccount(settings);
  say("Paws, the VM and the network are real. Linear, GitHub and the agent are stand-ins.");
  await step(`${account.title} and Tailscale are ready`, () => accountsReady(settings));
  const root = mkdtempSync(join(tmpdir(), "paws-real-"));
  try {
    const github = await standInGitHub(join(root, "github"));
    try {
      const paws = await step("A new Paws started", () =>
        openRealPaws(standInPaws(settings, join(root, "paws"))),
      );
      try {
        await step("Paws answers in the network", () => answersInNetwork(wait));
        await step("Paws works in the stand-in repository", () =>
          connectStandIn(paws, github.fields),
        );
        await linearRun({
          ...{ store: paws.store, steps, say, wait },
          runId: new Date().toISOString().replace(/\D/g, "").slice(0, 14),
          ...standInServices(paws, github.code),
          account,
          network: tailnet(settings.PAWS_REAL_TAILSCALE_SECRET),
        });
      } finally {
        await paws.stop();
      }
    } finally {
      await github.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
