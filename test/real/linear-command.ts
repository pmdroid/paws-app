import {
  distinctWorkspaceRepositoriesSteps,
  issueSourceInstallSteps,
  issueSourceValueSteps,
  linkedIdentityMemberSteps,
  type Db,
} from "../../src/db";
import { publicRepository } from "./github";
import { linearAccount } from "./linear";
import { linearRun } from "./linear-run";
import { openRealPaws, ownPlugin } from "./paws";
import { scriptedAgent } from "./scripted-agent";
import type { RealSettings } from "./settings";
import { check, type Steps, type Wait } from "./steps";
import { accountsReady, answersInNetwork, tailnet } from "./vm-command";
import { vmAccount } from "./vm-account";

type Options = {
  settings: RealSettings["linear"];
  steps: Steps;
  say(line: string): void;
  wait: Wait;
};

/* Why: GitHub and Linear are connected once, in the browser, so this Paws keeps its folder. */
export const keptPaws = (settings: RealSettings["linear"]) => ({
  home: settings.PAWS_REAL_HOME,
  vms: vmAccount(settings).plugin,
  tailscaleSecret: settings.PAWS_REAL_TAILSCALE_SECRET,
  plugins: [
    ownPlugin("github"),
    ownPlugin("linear"),
    ...scriptedAgent(vmAccount(settings)).plugins,
  ],
  accounts: ["scripted"],
  env: {
    PAWS_PORT: "8787",
    PAWS_WEBHOOK_PORT: "8790",
    PAWS_WEBHOOK_URL: settings.PAWS_REAL_WEBHOOK_URL,
  },
});

type Workspace = Awaited<ReturnType<ReturnType<typeof linearAccount>["workspace"]>>;

/* Security: The run creates and deletes an issue and merges into a repository. So Paws must be
 * connected to the workspace of the test key, and to the test repository and no other.
 */
export async function connectedTo(
  store: Db,
  workspaceId: string,
  repository: string,
  linear: Pick<Workspace, "userId" | "organizationId">,
): Promise<string> {
  const { found, saved, member, repositories } = await store.run(function* (q) {
    const install = yield* issueSourceInstallSteps(q, workspaceId, "linear");
    return {
      found: install,
      saved: install && (yield* issueSourceValueSteps(q, install.id, "value", "installation")),
      member: install && (yield* linkedIdentityMemberSteps(q, install.id, linear.userId)),
      repositories: yield* distinctWorkspaceRepositoriesSteps(q),
    };
  });
  check(found?.state === "connected", "Paws isn't connected to Linear yet.");
  const connected = saved?.value as { organizationId?: string; appUserId?: string } | undefined;
  check(
    connected?.organizationId === linear.organizationId && !!connected.appUserId,
    "Paws is connected to another Linear workspace than the test key.",
  );
  check(!!member, "The person of the Linear key hasn't linked their account in Paws.");
  check(
    repositories.length === 1 && repositories[0]!.toLowerCase() === repository.toLowerCase(),
    `Paws must work in ${repository} alone. It works in ${repositories.join(", ") || "none"}.`,
  );
  return connected.appUserId;
}

export async function linearCommand({ settings, steps, say, wait }: Options): Promise<void> {
  const { step } = steps;
  const account = vmAccount(settings);
  const repository = settings.PAWS_REAL_GITHUB_REPOSITORY;
  const linear = linearAccount(settings);
  const workspace = await step(`${account.title}, Tailscale and Linear are ready`, async () => {
    await accountsReady(settings);
    return linear.workspace();
  });
  const paws = await step("Paws started", () => openRealPaws(keptPaws(settings)));
  try {
    await step("Paws answers in the network", () => answersInNetwork(wait));
    const delegateId = await step("Paws is connected to the test accounts alone", () =>
      connectedTo(paws.store, paws.workspaceId, repository, workspace),
    );
    await linearRun({
      ...{ store: paws.store, steps, say, wait },
      runId: new Date().toISOString().replace(/\D/g, "").slice(0, 14),
      linear: {
        ...linear,
        start: (issue) => linear.create({ ...issue, teamId: workspace.teamId, delegateId }),
      },
      github: publicRepository(repository),
      account,
      network: tailnet(settings.PAWS_REAL_TAILSCALE_SECRET),
    });
  } finally {
    await paws.stop();
  }
}
