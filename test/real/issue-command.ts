import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { itemOfIssue, linearRun, vmGone } from "./linear-run";
import { openRealPaws, ownPlugin } from "./paws";
import { pullRequestRun, type PullRequestCaseName } from "./pull-request-run";
import { scriptedAgent } from "./scripted-agent";
import type { RealSettings } from "./settings";
import { connectStandIn, linkPerson, standInGitHub, standInServices } from "./stand-ins";
import type { Steps, Wait } from "./steps";
import { accountsReady, answersInNetwork, tailnet } from "./vm-command";
import { vmAccount } from "./vm-account";
import { removeVmNow } from "./vm-life";

const WEBHOOK_PORT = 8790;

type Options = {
  settings: RealSettings["vm"];
  /* Why: What goes wrong around the pull request, or nothing. */
  name: PullRequestCaseName | null;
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
  env: {
    PAWS_WEBHOOK_PORT: String(WEBHOOK_PORT),
    PAWS_WEBHOOK_URL: "https://hooks.example",
  },
});

/* Why: Paws' whole way from an issue to its merge on a real VM, with no account but the VM
 * provider's and Tailscale's.
 */
export async function issueCommand(options: Options): Promise<void> {
  const { settings, name, steps, say } = options;
  const { step } = steps;
  const account = vmAccount(settings);
  say("Paws, the VM and the network are real. Linear, GitHub and the agent are stand-ins.");
  await step(`${account.title} and Tailscale are ready`, () => accountsReady(settings));
  const root = mkdtempSync(join(tmpdir(), "paws-real-"));
  const runId = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  try {
    const { live, fields, stop } = await standInGitHub(join(root, "github"), runId, name);
    const wait: Wait = async (ms) => {
      await live.look();
      await options.wait(ms);
    };
    try {
      const paws = await step("A new Paws started", () =>
        openRealPaws(standInPaws(settings, join(root, "paws"))),
      );
      try {
        const { store } = paws;
        await step("Paws answers in the network", () => answersInNetwork(wait));
        await step("Paws works in the stand-in repository", async () => {
          await connectStandIn(paws, fields);
          await linkPerson(paws);
          live.listen(WEBHOOK_PORT);
        });
        const services = standInServices(paws, live.code);
        const network = tailnet(settings.PAWS_REAL_TAILSCALE_SECRET);
        const run = { store, runId, ...services, steps, say, wait, account, network };
        if (!name) return await linearRun(run);
        let issueId: string | null = null;
        let ended = false;
        const linear: typeof services.linear = {
          start: async (issue) => (issueId = await services.linear.start(issue)),
        };
        try {
          const merged = await pullRequestRun({ ...run, linear, name, live });
          if (!merged) return;
          await vmGone(run, merged);
          ended = true;
        } finally {
          // Why: Paws keeps the VM while it waits for an answer, and this run has nobody to give one.
          const itemId = issueId && !ended && (await itemOfIssue(store, issueId));
          if (itemId) await removeVmNow({ ...run, itemId });
        }
      } finally {
        await paws.stop();
      }
    } finally {
      await stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
