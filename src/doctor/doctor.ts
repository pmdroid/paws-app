import { journalCaught } from "../journal";
import { accessSync, constants, statSync } from "node:fs";
import { resolve } from "node:path";
import type { GitReader } from "../closeout-spec";
import { checkSecrets, isOwnedSecretName, secretFilesOnDisk, storedSecrets } from "../credentials";
import {
  LINEAR_WORKSPACE_REQUIRED,
  loadEnv,
  pawsPaths,
  type EnvSource,
  isTailnetUrl,
  type VmProviderTokenStatus,
  type TailscaleAuthKeyStatus,
} from "../config";
import type { Db } from "../db";
import {
  linearConnected,
  realProbeFacts,
  type CodeHostHealth,
  type GitHubDoctorFacts,
  type ProbeFacts,
} from "./probe";

export type DoctorCheck = {
  name: string;
  label?: string;
  ok: boolean;
  detail: string;
  fix?: string;
  note?: boolean;
};

export type DoctorContext = {
  deployLagUnavailable?: string | null;
};

export type DoctorProbe = {
  which(bin: string): string | null;
  stat(path: string): { mode: number } | null;
  canWrite(dir: string): boolean;
  bunVersion: string | null;
  env: EnvSource;
  facts: ProbeFacts;
};

const FIX = {
  git: "Install git and put it on PATH.",
  bun: "Install Bun 1.4 or newer and run this process with bun.",
  home: "Create ~/.paws and make sure this user can write it.",
  linearClient:
    "Set LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET together in the service environment, or remove both and enter the client through the setup link.",
  config: "Fix the setting the detail names, then restart Paws.",
  workspace: LINEAR_WORKSPACE_REQUIRED,
  standaloneWorkspace:
    'Run "paws setup-link", open the link and sign in with GitHub to become the first admin.',
  localWorkspace:
    "Restart Paws with PAWS_SIGN_IN=local, then read its log if the owner is still missing.",
  closeout: "Fix .agents/closeout.yaml on origin/main.",
  pawsConfig: "Add a valid .agents/paws.yaml on origin/main (at least `version: 1`)",
  repo: "Connect GitHub and choose repositories in workspace settings.",
  publicUrl: "Set PAWS_PUBLIC_URL to the public https origin.",
  githubApp:
    "Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH (mode 0600), or save the GitHub App in Workspace > Integrations (docs/github-app.md).",
  tailscaleAuthKey:
    "Create a Tailscale OAuth client with the auth_keys and devices:core scopes for tag:paws-runner (or a reusable, pre-authorized auth key tagged tag:paws-runner) and save it on Workspace › Runner VMs (docs/create-vm.md).",
  tailscaleOauth:
    "Open Workspace › Runner VMs, fix what the Tailscale check lists, and press Check now (docs/create-vm.md).",
  githubWebhook:
    "Enable the GitHub App webhook at PAWS_PUBLIC_URL/webhooks/github with GITHUB_WEBHOOK_SECRET and the Check runs, Check suites, Statuses, Pull requests, Pull request reviews, Pull request review comments, Issue comments and Merge groups events (docs/github-app.md).",
} as const;

const LOCAL_WITHOUT_WEBHOOK =
  "no signed GitHub webhook has arrived; without webhooks no work starts from GitHub issues, and comments on pull requests don't reach the agent (docs/standalone.md)";
const SOURCE_NOT_CONNECTED = "not connected; connect it in Settings › Integrations if you use it";

export function doctorChecks(probe: DoctorProbe, context: DoctorContext = {}): DoctorCheck[] {
  const env = loadEnv(probe.env);
  const paths = pawsPaths(env.home);
  const facts = probe.facts;
  const checks: DoctorCheck[] = [
    check("git", probe.which("git") !== null, probe.which("git") ?? "git is not on PATH", FIX.git),
    check(
      "bun",
      probe.bunVersion !== null,
      probe.bunVersion ?? "bun is not running this process",
      FIX.bun,
    ),
    check(
      "home",
      probe.canWrite(paths.home),
      probe.canWrite(paths.home) ? paths.home : `cannot write ${paths.home}`,
      FIX.home,
    ),
  ];
  if (linearConnected(facts)) {
    // Why: A local Paws keeps the OAuth client in the source's own settings, and the source checks it.
    const client = facts.linearClient;
    if (client && (!facts.local || client.error !== null)) checks.push(linearClientCheck(client));
    checks.push(facts.local ? localWorkspaceCheck(facts) : workspaceCheck(probe.env, facts));
    if (facts.configError !== null)
      checks.push(check("config", false, facts.configError, FIX.config));
  } else {
    // Invariant: A half-set OAuth client blocks sign-in, so it shows even before Linear is connected.
    if (facts.linearClient && facts.linearClient.error !== null)
      checks.push(linearClientCheck(facts.linearClient));
    if (facts.configError !== null)
      checks.push(check("config", false, facts.configError, FIX.config));
    if (facts.local) checks.push(localWorkspaceCheck(facts), note("linear", SOURCE_NOT_CONNECTED));
    else if (facts.linearConnected === false) checks.push(standaloneWorkspaceCheck(facts));
  }
  checks.push(...codeHostRows(probe, facts));
  checks.push(
    closeoutCheck(facts),
    ...(facts.local && facts.repos.length === 0
      ? [note("repository", "no repository yet; questions, files and plans need none")]
      : repositoryChecks(facts)),
  );
  if (context.deployLagUnavailable)
    checks.push(note("deploy-lag", `deploy lag can't be checked: ${context.deployLagUnavailable}`));
  if (facts.secrets) checks.push(secretsCheck(facts.secrets), ...secretFileChecks(facts.secrets));
  for (const { id, label, status } of facts.vmKeys ?? []) {
    const fix = `Save a valid ${label} API key on its page under Workspace › Plugins (docs/create-vm.md).`;
    checks.push({ ...providerKeyCheck(id, label, status, fix), label });
  }

  if (facts.tailscaleAuthKey !== undefined)
    checks.push(
      tailscaleAuthKeyCheck(
        facts.tailscaleAuthKey,
        isTailnetUrl(facts.publicUrl),
        facts.tailscaleSetup,
      ),
    );
  if (facts.webhooks) {
    checks.push(
      check(
        "public-url",
        facts.publicUrl !== null && facts.publicUrl.startsWith("https://"),
        facts.publicUrl ?? "PAWS_PUBLIC_URL must be the public https origin",
        FIX.publicUrl,
      ),
    );
  }
  if (
    facts.webhooks ||
    (facts.githubWebhookSecret ?? env.githubWebhookSecret !== null) ||
    facts.githubDelivery
  ) {
    const delivery = facts.githubDelivery ?? null;
    if (facts.local && delivery === null)
      checks.push(note("github-webhook", LOCAL_WITHOUT_WEBHOOK));
    else
      checks.push(
        check(
          "github-webhook",
          delivery !== null,
          delivery === null
            ? "no signed GitHub webhook delivery has arrived"
            : `last ${delivery.event} delivery at ${new Date(delivery.receivedAt).toISOString()}`,
          FIX.githubWebhook,
        ),
      );
  }
  return checks;
}

// Why: The Linear plugin reports its own client and workspace rows. A core row with the same name stays only when it finds a problem the plugin's rows pass.
export function withSourceChecks(
  core: readonly DoctorCheck[],
  source: readonly DoctorCheck[],
): DoctorCheck[] {
  return [
    ...core.filter((row) => {
      const same = source.filter((item) => item.name === row.name);
      return same.length === 0 || (!row.ok && same.every((item) => item.ok));
    }),
    ...source,
  ];
}

export function formatDoctor(checks: readonly DoctorCheck[]): string {
  const lines = ["paws doctor"];
  for (const item of checks) {
    const label = item.note ? "note" : item.ok ? "ok" : "missing";
    lines.push(`${label} ${item.name}: ${item.detail}`);
    if (!item.ok && item.fix) lines.push(`  fix: ${item.fix}`);
  }
  return lines.join("\n");
}

export async function realProbe(
  env: EnvSource,
  store: Db,
  git?: GitReader,
  codeHost?: CodeHostHealth,
): Promise<DoctorProbe> {
  const secretsDir = pawsPaths(loadEnv(env).home).secretsDir;
  const stored = storedSecrets()?.map((row) => resolve(secretsDir, row.name)) ?? null;
  const secrets = { ...checkSecrets(secretsDir), stored, files: secretFilesOnDisk(secretsDir) };
  let facts: ProbeFacts;
  try {
    facts = { ...(await realProbeFacts(env, store, git, codeHost)), secrets };
  } catch (error) {
    if (secrets.failed.length === 0) throw error;
    throw new Error(formatDoctor([secretsCheck(secrets)]), { cause: error });
  }
  return {
    env,
    facts,
    bunVersion: typeof Bun === "undefined" ? null : Bun.version,
    which(bin) {
      const command = bin.split(/\s+/)[0];
      if (command === undefined || command.length === 0) return null;
      return Bun.which(command);
    },
    stat(path) {
      if (facts.secrets?.stored?.includes(resolve(path))) return { mode: 0o100600 };
      try {
        return { mode: statSync(path).mode };
      } catch (caughtError1) {
        journalCaught(caughtError1, "doctor.stat.statSync", null, "prerequisite may be absent");
        return null;
      }
    },
    canWrite(dir) {
      try {
        accessSync(dir, constants.W_OK);
        return true;
      } catch (caughtError2) {
        journalCaught(
          caughtError2,
          "doctor.canWrite.accessSync",
          null,
          "prerequisite may be absent",
        );
        return false;
      }
    },
  };
}

const NO_GITHUB_PLUGIN =
  "the GitHub plugin (@pmdroid/paws-plugin-github) isn't running, so work on repositories waits; install or update it and restart Paws";

function codeHostRows(probe: DoctorProbe, facts: ProbeFacts): readonly DoctorCheck[] {
  const { appId, privateKeyPath } = facts.githubDoctor;
  if (facts.local && appId === null && privateKeyPath === null)
    return [note("github", SOURCE_NOT_CONNECTED)];
  if (facts.codeHost === null) return [note("github", NO_GITHUB_PLUGIN)];
  const credentials = githubAppCheck(probe, facts.githubDoctor);
  return credentials.ok ? [credentials, ...facts.codeHost] : [credentials];
}

function linearClientCheck(client: NonNullable<ProbeFacts["linearClient"]>): DoctorCheck {
  if (client.error !== null) return check("linear-client", false, client.error, FIX.linearClient);
  if (client.client === "unset")
    return check("linear-client", false, "no Linear OAuth client", FIX.linearClient);
  return check("linear-client", true, `OAuth client from ${client.client}`);
}

function workspaceCheck(env: EnvSource, facts: ProbeFacts): DoctorCheck {
  if (env.PAWS_PUBLIC_DASHBOARD !== "1")
    return check("linear-workspace", false, "PAWS_PUBLIC_DASHBOARD is not 1", FIX.workspace);
  if (!facts.workspace)
    return check(
      "linear-workspace",
      false,
      "no Linear workspace admin has signed in",
      FIX.workspace,
    );
  return check("linear-workspace", true, facts.workspace);
}

function standaloneWorkspaceCheck(facts: ProbeFacts): DoctorCheck {
  return facts.workspace
    ? check("workspace", true, facts.workspace)
    : check("workspace", false, "no admin has signed in with GitHub yet", FIX.standaloneWorkspace);
}

function localWorkspaceCheck(facts: ProbeFacts): DoctorCheck {
  return facts.workspace
    ? check("workspace", true, facts.workspace)
    : check("workspace", false, "this local Paws has no workspace", FIX.localWorkspace);
}

function repositoryChecks({ repos, pawsConfig, codeHost }: ProbeFacts): DoctorCheck[] {
  const repoOk = repos.length > 0 && repos.every((repo) => /^[^/\s]+\/[^/\s]+$/.test(repo));
  // Why: Without a code host nobody can read the file, and the GitHub row says so.
  const unread = codeHost === null && repos.length > 0;
  const config = check(
    "paws-config",
    pawsConfig.ok,
    pawsConfig.detail,
    pawsConfig.ok ? undefined : FIX.pawsConfig,
  );
  return [
    ...(unread ? [] : [config]),
    check(
      "repository",
      repoOk,
      repoOk
        ? repos.join(", ")
        : repos.length === 0
          ? "no repository is chosen"
          : "repository must be owner/name",
      FIX.repo,
    ),
  ];
}

function closeoutCheck(facts: ProbeFacts): DoctorCheck {
  if (facts.closeout.ok) return check("closeout", true, facts.closeout.detail);
  return check("closeout", false, facts.closeout.detail, facts.closeout.fix ?? FIX.closeout);
}

function githubAppCheck(probe: DoctorProbe, github: GitHubDoctorFacts): DoctorCheck {
  const { appId, privateKeyPath: keyPath, privateKeyReadable: readable } = github;
  if (keyPath === null && appId !== null)
    return readable
      ? check("github-app", true, `app ${appId} configured (key saved in Settings)`)
      : check("github-app", false, "GitHub App private key is missing", FIX.githubApp);
  const keyStat = keyPath === null ? null : probe.stat(keyPath);
  const mode = keyStat === null ? null : keyStat.mode & 0o777;
  if (appId !== null && keyStat !== null && readable === false)
    return check("github-app", false, "GitHub App private key is not a usable key", FIX.githubApp);
  const ok = appId !== null && keyStat !== null && (mode === 0o600 || mode === 0o400);
  return check("github-app", ok, githubDetail(appId, keyStat !== null, mode), FIX.githubApp);
}

function providerKeyCheck(
  name: string,
  label: string,
  status: VmProviderTokenStatus,
  fix: string,
): DoctorCheck {
  switch (status) {
    case "readable":
      return check(name, true, "token present and readable");
    case "absent":
      return note(name, `no ${label} key; Paws cannot create runner VMs on ${label}`);
    case "empty":
      return check(name, false, `the saved ${label} key is empty`, fix);
    case "unreadable":
      return check(name, false, `the saved ${label} key cannot be read`, fix);
  }
}

function tailscaleAuthKeyCheck(
  status: TailscaleAuthKeyStatus,
  tailnet: boolean,
  setup: ProbeFacts["tailscaleSetup"],
): DoctorCheck {
  switch (status) {
    case "readable":
      if (setup?.kind !== "oauth-client")
        return check("tailscale-authkey", true, "auth key present and readable");
      if (setup.check === null)
        return check(
          "tailscale-authkey",
          true,
          "OAuth client saved; its setup check has not run yet",
        );
      return setup.check.state === "working" || setup.check.state === "limited"
        ? check("tailscale-authkey", true, `OAuth client: ${setup.check.message}`)
        : check(
            "tailscale-authkey",
            false,
            `OAuth client: ${setup.check.message}`,
            FIX.tailscaleOauth,
          );
    case "absent":
      return tailnet
        ? check(
            "tailscale-authkey",
            false,
            "PAWS_PUBLIC_URL is on a tailnet and there is no Tailscale OAuth client or auth key; Create VM refuses",
            FIX.tailscaleAuthKey,
          )
        : note("tailscale-authkey", "no Tailscale auth key; Create VM VMs join no tailnet");
    case "empty":
      return check(
        "tailscale-authkey",
        false,
        "the saved Tailscale auth key is empty",
        FIX.tailscaleAuthKey,
      );
    case "unreadable":
      return check(
        "tailscale-authkey",
        false,
        "the saved Tailscale auth key cannot be read",
        FIX.tailscaleAuthKey,
      );
  }
}

function note(name: string, detail: string): DoctorCheck {
  return { name, ok: true, detail, note: true };
}

function secretsCheck(secrets: NonNullable<ProbeFacts["secrets"]>): DoctorCheck {
  const key = process.env.PAWS_SECRET_KEY ? "PAWS_SECRET_KEY" : "the .envelope-key file";
  if (secrets.failed.length > 0 && !secrets.failed.some(isOwnedSecretName))
    return {
      name: "secrets",
      ok: false,
      note: true,
      detail: `${secrets.failed.join(", ")} in ${secrets.where} aren't Paws secrets and can't be decrypted with the current key`,
      fix: "Remove them: they aren't used.",
    };
  return check(
    "secrets",
    secrets.failed.length === 0,
    secrets.failed.length === 0
      ? `${secrets.count} read from ${secrets.where} with ${key}`
      : `${key} does not decrypt ${secrets.failed.join(", ")} in ${secrets.where}`,
    "Set PAWS_SECRET_KEY to the base64 of the .envelope-key these secrets were written with.",
  );
}

function secretFileChecks({ files }: NonNullable<ProbeFacts["secrets"]>): DoctorCheck[] {
  if (files === undefined) return [];
  const checks: DoctorCheck[] = [];
  if (files.kept > 0)
    checks.push(
      check(
        "secret-files",
        false,
        `${files.kept} secret ${files.kept === 1 ? "file" : "files"} still on disk besides the table`,
        "Paws journals at startup why it kept each file. Save the right value through Paws, then restart it.",
      ),
    );
  if (files.retired.length > 0)
    checks.push(
      note(
        "secret-files-retired",
        `retired copies in ${files.retired.join(", ")} are still usable secrets on this host; Paws deletes a folder at startup once it is 24 hours old, its files decrypt from the table and the previous start completed`,
      ),
    );
  return checks;
}

function check(name: string, ok: boolean, detail: string, fix?: string): DoctorCheck {
  return fix === undefined ? { name, ok, detail } : { name, ok, detail, fix };
}

function githubDetail(appId: string | null, keyExists: boolean, mode: number | null): string {
  if (appId === null) return "GitHub App id is required";
  if (!keyExists) return "GitHub App private key file is missing";
  if (mode !== 0o600 && mode !== 0o400) return "GitHub App private key must be mode 0600";
  return `app ${appId} configured`;
}
